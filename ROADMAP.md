# Wharfie roadmap

**Release state updated 2026-12-30 · Proposed delivery order**

Package a JavaScript, TypeScript or Rust CLI, leave work running on a trusted
host, then reconnect with the same executable to see what happened and change
what runs next. That's the [product goal](PROJECT.md).

**Engineering priority, 2027-01-01:** Node orchestration is
[maintenance-only](docs/architecture/dual-engine-plan.md#freeze-and-baseline).
The [proposed design](docs/architecture/dual-engine-plan.md) pairs five
authoring front ends with two independent engines. Start the conformance
contract and Blood feasibility probes together, then run the
[same crash and replay proof](docs/architecture/dual-engine-first-proof.md)
on Rust and Blood. Follow [#476](https://github.com/wharfie/wharfie/issues/476)
for progress. Existing service support and release qualification continue.

**For the next preview, prove single-host operation beyond hosted checks.** Verify that
operators can inspect a busy service, recover after a crash and roll back an
update on AWS and Hetzner.

## Release state

- **Published preview: [v0.0.20](https://github.com/wharfie/wharfie/releases/tag/v0.0.20)**
  (`84bd9bc39e03fbf713055a4a59081c3283abb229`), December 30, 2026. Use
  `@wharfie/wharfie@0.0.20` on npm (`preview`, not `latest`); the AWS companion
  is a GitHub download only.
  [Hosted checks](docs/guides/recipient-preview.md#release-evidence) covered
  public downloads, a disposable Linux service account and an external
  Cargo project including result replay. No live AWS or Hetzner checks,
  operational soak or in-place upgrade from v0.0.19. Start with a fresh
  data root or new deployment.
- **[0.0.21 candidate](docs/guides/preview-release.md#check-the-0021-candidate) on `master`, not in v0.0.20:** [local MCP usage](docs/guides/rust/mcp.md#inspect-local-mcp-usage)
  (#412) and [schedule failure checks](docs/guides/rust/health.md#find-a-schedule-that-keeps-failing)
  (#421) for the Rust resident. Rebuild with the candidate commit to try them.
- **Previous preview: [v0.0.19](https://github.com/wharfie/wharfie/releases/tag/v0.0.19)**
  (`f1c396428850b2c00190f431dba2e8acb0d7d942`). [Hosted checks only](docs/guides/recipient-preview.md#release-evidence).
  It was the first published preview to include the [#183 fix](https://github.com/wharfie/wharfie/issues/183)
  for operator reads during writes and to [require confirmation](docs/guides/cli/deployment.md#confirm-cloud-data-loss)
  for the exact host incarnation before destroy ([#128](https://github.com/wharfie/wharfie/issues/128)).
- **Tagged, unpublished: v0.0.18** (`8402c4cc`). On December 5, 2026,
  publication stopped at the
  [fresh consumer audit](docs/guides/development-validation.md#production-dependency-audit)
  because of tar 7 advisories. Preserve the tag and its artifacts.
- **Earlier preview: v0.0.17** (`ea93520d`). Its [48-hour soak](docs/guides/operational-soak.md#november-2026-campaign-result-v0017)
  passed 192/192 workflows on each provider. Its [operator workarounds](docs/guides/recipient-preview.md#known-issue-operator-commands-while-the-service-writes)
  still apply to old executables.

<a id="current-truth"></a>

<a id="merged-in-source"></a>

## What you can run today

[Rust applications](docs/guides/rust-applications.md) can use the
`v0.0.20` Git tag for both SDK crates. Cargo links the app, resident and
SQLite without Node. The [Rust operator](docs/guides/rust-operations.md)
supports named runs, runtime jobs, schedules, webhooks, local MCP tools,
Linux systemd and macOS login services, backups and revision handoff.
[ADR 0051](docs/architecture/decisions/0051-rust-application-authoring.md)
defines the two hosts and the remaining service validation criteria.

The [v0.0.20 Node builder](docs/guides/installation.md) packages JS/TS or
[compiled programs](docs/guides/native-applications.md), including mixed
native and JS/TS activities. Node and Rust stores aren't interchangeable.
Rebuild the application to pick up new packaged commands.

- **Bring your CLI.** [`wharfie app init`](docs/guides/existing-cli.md) creates
  a manifest for an existing ESM project. Opt one exported operation into a
  workflow with `--durable` (#217). A worker can also start named workflows
  from [authenticated webhooks](docs/guides/workflow-webhooks.md) (#211).
- **Supervise local work.** #215 adds optional workflow activity deadlines,
  supervised helpers, writer groups,
  [packaged same-parent worker replacement](docs/guides/cli/resident.md#supervise-one-packaged-worker)
  and [scheduled revision handoff](docs/guides/cli/resident.md#pause-drain-and-switch-revisions).
  Schedules can [use a time zone, coalesce overlapping runs and start at macOS
  login](docs/guides/application-structure.md#choose-a-calendar-and-login-behavior).
  [`retire-unknown`](docs/guides/cli/recovery.md#retire-an-unknown-workflow-outcome)
  ends scheduling for a blocked run without claiming how it finished.
  Inspected takeover remains the default after a crash with active authority.
  [ADRs 0043–0050](docs/architecture/decisions/README.md) are still proposed.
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

**Checkout experiments:** [hosting JS/TS on the Rust resident](#in-parallel-measure-the-rust-resident),
[trusted-node recovery on one host](#later-recover-on-a-second-trusted-machine)
and [remote Rust builds](experiments/builders/README.md) are outside the
preview. The [native check client](experiments/builders/candidate.md) runs
checks on a named SSH host. The [Hetzner pilot](experiments/builders/hetzner/README.md)
is specific to Marginal; live [CodeBuild operations](experiments/builders/serverless/README.md)
are disabled.

<a id="outcome-1-a-local-cli-becomes-a-durable-portable-service"></a>
<a id="work-next"></a>

## Now: verify the next preview

These are goals for the **next candidate**, not results for v0.0.20.

1. **Keep the consumer audit green.** [CI](.github/workflows/ci.yml) and the
   [tag build](.github/workflows/release-preview.yml) now
   [audit the exact core tarball](docs/guides/development-validation.md#production-dependency-audit)
   in a fresh consumer before handoff. Check that the candidate and release
   tarballs match byte for byte. Repeat the audit at publication because
   resolution and advisories can change.
2. **Freeze one candidate.** Align core, the AWS companion, peer versions,
   lockfile and `hello-world` dependency. Pass the full CI suite
   ([development checks](docs/guides/development-validation.md), Linux
   single-executable application (SEA), `node-free`, `rust-runtime`,
   `remote-recovery`, `magnetic-first-run`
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
   [confirmed `deployment destroy`](docs/guides/cli/deployment.md#confirm-cloud-data-loss)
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
  The [journal capacity proof](docs/guides/deployment-journal-capacity.md)
  counts three records per settled update or rollback, including recovery
  after a lost activation reply. Track extra drain renewals against the
  4,096-record limit and preserve the 32-record recovery reserve. Delete
  or quarantine legacy AWS abstractions that don't serve this lifecycle
  before adding another provider or topology.
- **Verify AWS launch recovery.** [Provisioning](src/deployment/providers/aws/single-node-provisioning.js)
  reports a [recognized first-request refusal](docs/guides/installation.md#recovering-an-interrupted-first-apply)
  after checking inventory. Exercise cleanup
  without a new launch, and separately verify that an earlier lost reply
  still requires reconciliation even if a later request is refused.
- **Let data outlive a cloud host.** A destroyed or lost host takes its root
  disk with it, and `deployment exec` can't run the [cold backup](docs/guides/backup-restore.md)
  because it requires a running service. Design and prove a retained-data
  capability before claiming durability beyond the root disk's lifetime.
  Route any new engine behavior through the Rust/Blood contract.
  Abrupt power and disk loss are untested.
- **Trim the first install.** The [August 6 measurement](docs/product/magnetic-first-run.md#acceptance-check)
  was 205 npm packages and a 148.5 MiB macOS executable. Measure the next
  candidate, then reduce both.

<a id="in-parallel-measure-the-rust-resident"></a>

## In parallel: evaluate the JS/TS bridge

Carry the experiment's test cases into the proposed
[JS/TS front end](docs/architecture/dual-engine-plan.md#front-end-delivery)
for both engines. In that design Node runs application code; the selected
engine schedules and recovers work.

The [bridge](experiments/rust-runtime/README.md#build-and-run-a-javascript-application)
runs JS/TS in Node children under the Rust resident. It is separate from
the supported Cargo path for Rust apps. Trusted apps under
one Unix user can [share a verified Node image](experiments/rust-runtime/README.md#node-image-reuse)
across data roots. The bridge builder rejects schedules, webhooks, MCP,
external activity packages, step deadlines and uncertainty policies.

**[Five full Linux x64 trials](experiments/rust-runtime/README.md#linux-results)
ran on December 26** at `43f0b944` on one shared GitHub runner. With 32
waiting runs, median idle proportional set size (PSS) was 188 MiB for Node SEA
and 3.7 MiB for both the bridge and native Rust. The bridge still starts
Node for each activity. It took 15.4 seconds to drain 100 runs versus
14.9 for SEA and 5.2 for native Rust. These are fixture results, not
measurements of the v0.0.20 release.

Both Rust configurations met the proposed thresholds on that runner:
halve total and anonymous idle PSS, allow at most 20% higher p95 serial
latency and 5% higher warm cgroup peak. [Repeat the comparison](experiments/rust-runtime/README.md#paired-linux-proof)
on representative hardware. Before reconsidering the JS/TS default, prove
the bridge can handle multi-revision recovery, service updates and rollback,
storage compatibility and the same operator commands as the Node host.

<a id="outcome-2-a-failed-coordinator-can-be-safely-replaced"></a>
<a id="work-next-1"></a>

## Later: recover on a second trusted machine

Route new work to a separate Rust/Blood distributed profile after single-host
qualification. Preserve the Node proofs below as evidence. The Node
orchestration freeze includes activation of internal features.

The [trusted-node proof](docs/guides/trusted-node-proof.md) exercises enrollment,
revocation, exact revision and capability checks, mutual TLS, single-use
leases and recovery under a newer coordinator epoch. It now covers worker
outage and rejoin: unrelated work proceeds, but a lost connection after
activity entry leaves that run blocked for reconciliation. It uses independent
processes on **one host**, a provider-shaped test client and local payload
and snapshot fixtures. The [live DynamoDB supervisor proof](llm/checkpoints/2026-08-28-resident-dynamodb-authority-supervisor.md)
is separate. The activation-readiness decision remains **NO-GO**: the public
DynamoDB resident gate stays closed, and there is no packaged mesh command or
public automatic failover.

For the proposed profile, provision restricted lease redemption, cross-host
service ownership and real cross-host payload and snapshot storage.
On two machines, pin one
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
when a real application needs them. Route new orchestration behavior through
the common conformance contract to both Rust and Blood.
More providers, topologies or resource types need both a passing two-provider
proof and an explicit capability decision.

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

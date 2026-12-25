# Wharfie roadmap

**Updated 2026-12-24 · Proposed delivery order**

Package a JavaScript or TypeScript CLI, leave work running on a trusted Linux
host, then reconnect with the same executable to see what happened and change
what runs next. That's the [product goal](PROJECT.md).

**First, ship a verified single-host preview on Node.** Catch dependency
failures before provisioning hosts. Then prove that operators can inspect a
busy service, recover after a crash and roll back an update on AWS and Hetzner.

## Release state

- **Published preview: [v0.0.17](docs/guides/recipient-preview.md#release-evidence)**
  (`ea93520d`). Use npm's `preview` channel or the matching GitHub prerelease.
  Its 48-hour soak passed 192/192 workflows on each provider. Operator commands
  during writes can still cause stale reads or a resident exit. See the
  [workarounds](docs/guides/recipient-preview.md#known-issue-operator-commands-while-the-service-writes).
- **Tagged, unpublished: v0.0.18** (`8402c4cc`). It includes the fix for
  [#183](https://github.com/wharfie/wharfie/issues/183): serve reads through
  the resident and keep each LMDB store open in only one process at a time.
  On December 5, 2026, publication stopped at the
  [fresh consumer audit](docs/guides/development-validation.md#production-dependency-audit)
  because of tar 7 advisories. Preserve the tag and its artifacts.
- **Development checkout through `fe65fb07` (#224).** The
  [package manifest](package.json) still says `0.0.18`, but source has moved
  to tar 8 (#213) and includes the changes below. They need a new version and
  their own release evidence.

<a id="current-truth"></a>

## Merged in source

Use the [development builder](contributing/contributing.md#run-the-checkouts-cli)
and package fresh executables to try these changes. Installing a newer builder
doesn't change commands embedded in an existing app.

- **Bring your CLI.** [`wharfie app init`](docs/guides/existing-cli.md) creates
  a manifest for an existing ESM project. Opt one exported operation into a
  workflow with `--durable` (#217). A worker can also start named workflows
  from [authenticated webhooks](docs/guides/workflow-webhooks.md) (#211).
- **Supervise local work.** #215 adds optional workflow activity deadlines,
  supervised helpers, writer groups, `retire-unknown`,
  [packaged same-parent worker replacement](docs/guides/cli-reference.md#supervise-one-packaged-worker),
  [scheduled revision handoff](docs/guides/cli-reference.md#pause-drain-and-switch-revisions),
  and wall-clock time-zone and macOS login calendars. Inspected takeover
  remains the default after a crash with active authority.
  [ADRs 0043–0048](docs/architecture/decisions/README.md) are still proposed.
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

Two opt-in checkout experiments also merged (neither is generally available or
part of any preview release): the [Rust resident](#in-parallel-measure-the-rust-resident)
(#214) with shared Node images and a Linux comparison (#219), and a
[trusted-node proof](#later-recover-on-a-second-trusted-machine) on one host
(#222).

<a id="outcome-1-a-local-cli-becomes-a-durable-portable-service"></a>
<a id="work-next"></a>

## Now: verify the next preview

1. **Move the consumer audit earlier.** Reuse the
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
   Keep the full tag commit and six attested files together, holding publication
   until the live checks below pass.
3. **Exercise the packaged app.** On the frozen candidate's packaged executable
   (not just source unit tests), run `start`, `list`, `inspect` and confirmed
   `output` during writes. Require current committed reads, a single store
   holder and no resident exit. `status` should exit 0 for a successful read
   even when the worker is stopped. Check `doctor` for healthy (0), attention
   needed (2) and failed check (1). Replay a webhook after restarting the same
   revision: expect `202` with the original run ID, `409` on changed input
   and `401` on bad credentials.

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
   destroy only owned resources with A's `deployment destroy` and independently
   confirm their absence.

**Run endurance separately.** Use the [same candidate](docs/guides/operational-soak.md#rehearse-then-run)
for a 15-minute rehearsal (3/3 workflows) and a **48-hour soak** (192/192)
on each provider. Require one resident and boot throughout each soak, matching
history and physical entries, and no resource limit breaches. Review disk
growth and anonymous versus file-backed memory. Verify guest and controller
cleanup independently. A **72-hour run** (288 workflows per provider) is a
separate experiment.

**Publish the tested bytes.** Follow the [release procedure](docs/guides/preview-release.md#maintainer-release-boundary):
publish core to `preview-candidate`, verify registry provenance, the published
magnetic demo and the draft recipient, promote `preview`, finalize the
prerelease and check anonymous downloads. Update the public entry points
(including the separately published [docs landing page](docs/guides/docs-site.md))
and close #183 only once recipients can obtain the fix.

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
  as a separate-machine regression gate, and work down beginner-path install
  and executable weight.
- **Start the drain while busy.** Interrupt a managed switch with unfinished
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
  limit](docs/guides/deployment-journal-capacity.md) before designing rollover
  or treating one coordinator as indefinitely evolving; retain the 32-record
  recovery reserve. Decide and implement an explicit retained-data capability
  before making any durability claim beyond the current root-disk lifecycle
  (destroying a cloud host deletes its root-disk data; cold backup/restore is
  offline only). Delete or quarantine legacy AWS provider abstractions that do
  not serve this lifecycle before adding another provider or topology.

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

## Explicitly not now and roadmap discipline

- **Not now:** compatibility with Wharfie v1 or incidental reset-era APIs; a
  general cloud IaC engine; trustless or Byzantine mesh behavior;
  zero-interruption or multi-active coordinator HA beyond single-active
  replacement; a web UI before the CLI contract is excellent; a public
  multi-language application framework (TypeScript/Node stays the public
  authoring and orchestration boundary); a hosted Wharfie control plane
  requirement; arbitrary physical exactly-once execution; or additional
  providers, topologies or resource types before the two-provider proof and an
  explicit capability decision.
- **Discipline:** advance each outcome through an executable user-visible
  proof; add abstractions only to remove a demonstrated blocker; keep
  historical receipts in checkpoints, ADRs and tests; treat privileged, native,
  Docker, systemd, block-device and cloud proofs as explicit gates that clean
  their exact resources; and shrink or correct the design after a failed proof
  before growing the roadmap.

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

# Two orchestration engines, five front ends, one contract

Planning baseline: `2830ea99` · 2027-01-01 · [Proposed ADR 0052](decisions/0052-dual-engine-conformance.md) · [Tracker #476](https://github.com/wharfie/wharfie/issues/476)

**Current policy:** [Node orchestration is maintenance-only](#freeze-and-baseline).
The [supported hosts and defaults](../../PROJECT.md#language-boundary) and
[release evidence](../../ROADMAP.md#release-state) still apply.

**Proposed design:** build two independent engines, Rust and Blood. Give
authors a choice of Rust, JS/TS, Blood, Go or Python on either engine. All
ten pairs must run ordinary commands and durable workflows from one executable
for the selected target. The operator uses `<app> wharfie …` regardless of
language.

**[First proof and eight tasks](dual-engine-first-proof.md):** run the same
file check on each engine. Kill the coordinator during a timer, change the
file, take over, then replay after deleting the file. Require both file
fingerprints, the original due time and exactly two physical handler entries.
Use the same external handler bytes for both staged builds. In a separate
trial, kill the reporter after an unsafe attempt starts. Without reliable
terminal evidence, the invocation must block, not retry.

Start the contract and Blood toolchain work together. Once the compiler is
pinned, test storage and supervision in parallel. Defer the full SDK rollout
until both engines pass the staged proof. Repeat on a clean machine once the
packager exists. These are delivery gates, not current release capabilities.

## Freeze and baseline

Under the [charter](../../PROJECT.md#engine-direction), review what the Node
host can decide after the change. The freeze follows behavior through shared
modules, generated code, configuration and tools, even outside `src/`.

| Change | Disposition |
| --- | --- |
| New Node ledger, admission, scheduling, dispatch, retry, recovery, effect, placement, fencing, coordinator or operator behavior | Park the Node feature. Specify the rule, positive case and counterexample in the [common contract](#executable-contract) first. Implement independently in Rust and Blood. |
| Repair of an existing guarantee, compatibility, security or data integrity in a supported Node path | Maintenance only. Cite the existing guarantee, name the owner, give the smallest specific regression case and state the impact on releases, deployments and retained work. Restore that behavior without adding a capability. |
| JS/TS authoring, manifest compiler, dependency locking, activity adapters and transport, packaging, docs, build tooling, existing provider controller | Active outside orchestration. Show that the change cannot enable a new Node decision or transition. |
| Existing Node service, package and recovery checks | Keep required. A passing compatibility check does not add a third conforming engine. |

Treat `src/{ledger,application-state,service,storage,execution}` as frozen by
default, including internal mesh and DynamoDB activation. Inspect shared
`src/{operator,contracts,host,cli,packaging,deployment}` code and adapters
by the same rule. Split mixed changes and link the original issue. For
example, an adapter can carry a cancellation frame; deciding to retry a lost
attempt is engine work, even if implemented entirely in the adapter.
Keep new portable descriptors outside Node's acceptance path. Preserve the
old engine's tests, releases, backup instructions and operator commands.

[M1.01 (#484)](https://github.com/wharfie/wharfie/issues/484) owns the PR
routing check, repository guardrails and affected `docs/agents/` cards.
Test rejection of a feature both directly and via a shared module, acceptance
of a documented repair, and an adapter-only change with evidence of scope.
Paths and labels route review; neither authorizes a feature. Changes to
branch protection require a separate decision.

Today the [Node host](../../src/README.md) owns a local LMDB ledger and is the
package builder's default. The [Rust resident](../../sdk/rust/resident/src/lib.rs)
owns a separate SQLite store. [Hosting JS on Rust](../../experiments/rust-runtime/README.md)
is experimental; its builder rejects schedules, webhooks, MCP, external
activity packages, step deadlines and uncertainty policies. Blood, Go and
Python front ends and the Blood engine are planned. No performance result
establishes correctness or rollout readiness.

## Boundaries

```text
Rust    JS/TS    Blood    Go    Python       ordinary CLI + mapper + activities
  └───────────────┬───────────────┘
         locked application descriptor + target payloads
                  │    package for one explicit engine
        ┌─────────┴────────┐
     Rust core         Blood core             separate installations
     private DB        private DB
        └─────────┬────────┘
        Portable handler process contract    Activity Protocol v1 frames
                  │
             app handler
```

**Engine:** admit and deduplicate, persist plan and inputs, fence owners and
attempts, advance the cursor, manage timers/signals, dispatch, enforce
deadlines, record outcomes and evidence, recover, answer operator requests.
The Blood binary implements these itself in Blood. No Rust resident, Node
orchestration service, generated shared state machine or bridge to one.
Use a pinned upstream SQLite library via Blood's C ABI for the first local
profile if the spike passes. Verify locking, busy handling, transaction
rollback, sync, backup and reopen. Never infer those from SQL syntax or file
compatibility. A different storage engine needs the same proofs.

**Front end:** compile declarations to a bounded, strict, data-only
descriptor; preserve developer argv, stdio and exit status; map durable args
to one JSON input before admission; implement activity handlers. No SDK
scheduling, retry loops or direct ledger access. The engine revalidates the
descriptor. Keep existing v4, native v1 and Rust entry points; version the
new interchange separately. Reject unsupported fields, versions and
capabilities before creating durable work, including through the builder.

**Process contract:** [Activity Protocol v1](decisions/0010-versioned-activity-attempt-protocol.md)
defines messages, not process startup. Specify separately how the engine
invokes CLI, mapper and activity, including locked interpreter prefix and
arguments, settings, scratch directory, stderr policy, exit and group
cleanup. Base the wire on [native framing](../guides/native-activity-protocol.md):
4-byte big-endian length, bounded UTF-8 JSON, no waiting for EOF. Handle
fragmented input, backpressure and cancellation while stdin remains open.
Write sequential frames to stdout whether it is a pipe or a file. The
contract cannot depend on seeking, a TTY, Node globals or a particular engine.

**Store ownership:** bind engine, app, selected revision and schema at
initialization. Serialize competing initialization on the same root before
creating either database, and recover interrupted claims without guessing.
Refuse foreign or ambiguous roots before mutation, including during adoption,
handoff and restore. Existing binaries cannot enforce a new marker; always
isolate roots and fence old producers and services operationally.

## Work sequence

Start with [M1: staged recovery](https://github.com/wharfie/wharfie/issues/477)
and its [eight tasks](dual-engine-first-proof.md#pull-requests-in-dependency-order).
Then qualify [M2: local v1](https://github.com/wharfie/wharfie/issues/479),
[M3: distribution](https://github.com/wharfie/wharfie/issues/482) and
[M4: lifecycle](https://github.com/wharfie/wharfie/issues/487). Preparation
can overlap. Rust and Blood submit independent traces to E.

| Stream | Needs | Deliverable and exit test |
| --- | --- | --- |
| A · Contract | Freeze | `conformance/v1/` with descriptor, profiles, operator and process schemas, vectors, driver, mapper and standalone handler. Prove the judge accepts valid histories and detects intentional errors. |
| B · Rust baseline | A first-proof kit | Adapt the [resident](../../sdk/rust/resident/src/native.rs) for external programs. Pass the first proof including [matched and foreign evidence](dual-engine-first-proof.md#evidence-verifier-controls), then the full local v1 cases including reconciliation. Keep existing Cargo apps working. |
| C · Blood feasibility | Freeze | `experiments/blood-runtime/`: pass the [toolchain and systems probes](dual-engine-first-proof.md#blood-feasibility-gate) or publish a minimal blocker. |
| D · Independent Blood engine | A draft, C storage for admission; A kit and all C for dispatch | `engines/blood/`: implement local authority, transactional ledger, queue, cursor, attempt process and operator in Blood. Pass the first proof including [matched and foreign evidence](dual-engine-first-proof.md#evidence-verifier-controls), then add signals, interruptions and full reconciliation for local v1. |
| E · Core qualification | B, D | Pass all mandatory cases on each engine plus independent replay and crash checks. Close discrepancies or version the contract. No suppressed mismatches. |
| P · Package | A descriptor, one working engine | Seal and relocate an app with each available engine. Require tamper and cold-cache cases before counting a packaged pair. |
| F · SDKs | A wire kit; E and P for release | Prove a thin Rust handler and a second language early; then qualify five equivalent examples against the harness and both engines. All ten packaged pairs gate the complete portable profile. |
| G · Service and release | E, packaged pairs from F | Prove stopped backups, drains, upgrades, rollback and operator recovery per engine. Qualify platform-specific services, then remote single-host deployment. Publish precise support matrix, gaps and recovery runbooks. |

At C, if Blood cannot preserve a required invariant, isolate a minimal repro,
pin or repair the dependency, or use a narrow system-library binding. Keep
Blood experimental and Rust progress independent until the same case passes.
Do not substitute a Rust coordinator or relax expected outcomes. Pin and
requalify [Blood](https://github.com/anomalyco/blood) compiler updates.
Record compiler, linker, target, CPU baseline and SQLite versions.

## Executable contract

Keep the specification, mandatory case inventory, reviewed answers and
standalone driver together in `conformance/v1/`. Pin their digest in each
qualification result. New behavior starts with a rule, case and counterexample
reviewed separately from the implementation. The contract owner records any
conflict with accepted ADRs; both engine owners review the resolution.
Preserve old vectors. A breaking change requires a new contract version.
Never regenerate expected answers from either engine or the frozen Node host.

One fixture bundle consists of an immutable manifest, handler inputs, exact
steps, controlled observation points, permitted outcomes and forbidden
outcomes. A separate Python standard-library driver invokes binaries over
public commands and the activity wire protocol. Do not import a production
SDK, serializer or ledger. Keep reference answers under review; changes to
engines and expected results need independent justification. Start with
[identity cases](../../sdk/rust/apps/identity.test.mjs), [native framing](../guides/native-activity-protocol.md),
[process-death fixtures](../../test/recovery/) and [steady-file](../../examples/steady-file/).

Use a fresh root and destination namespace for each engine and case. Capture:

1. Public commands, JSON, exit codes and redacted diagnostics. Check disclosure
   with sentinels. No production secret or transcript in CI artifacts.
2. Physical observations: process launches, initialization, frames, **synced
   handler entries**, helpers and destination receipts. Count each separately.
3. Committed history: per-engine test-only readers export factual, ordered
   events and projections at a stable version, without calling production
   replay logic or interpreting the result. The driver independently folds
   the events and checks the committed prefix, cursor, pending work,
   holds and receipts against the other two views. [Rust's own file test](../../sdk/rust/apps/tests/native/steady_file.rs)
   reads starts separately because `completedActivities` counts steps.

Compare each result to the fixture before comparing engines. Deterministic
fixed-input ID vectors must match exactly. For real builds, verify the
declared revision scheme, stable identity on replay,
attempt uniqueness and all causal links. Compare time constraints and
partial orders for real clocks and independent work; don't discard deadlines,
identities, errors or duplicate events during normalization.
For races accept one complete allowed history, never a combination of fields
from different winners. Test the judge with a positive case, both legal
independent orderings, and one invalid mutation per rule. Require the named
assertion to fail. A timeout or blanket rejection is a broken harness.

After each step require [at most one authoritative outcome](decisions/0004-logical-outcomes-and-effects.md)
per invocation and exactly one when resolved. Uncertain work remains
unresolved. Use the [failure schedules](dual-engine-first-proof.md#failure-schedules)
on instrumented builds and repeat observable cases on release binaries.
Retain minimized traces and concrete barrier order, not just seeds.
A process kill does not prove power-loss safety.

### Mandatory local v1

| Case family | Required assertions |
| --- | --- |
| Codec and identity | Strict UTF-8, duplicate keys, numbers, Unicode and JS key ordering, bounds, unknown fields, versions, digest domains, wrong app/revision. Fail before handler entry. |
| Admission and replay | Race duplicate `start`/`submit`, lose the reply, restart. One identity and immutable decision; changed input conflicts. A retry may report `reused`, `changed: false` or a later projection. Never restore old authority. Mapper failure creates no run. |
| Activity and workflow | Foreground and queued, direct and linear, literal/input/prior output, failure and overflow. Persist outcome and successor atomically. No dispatch while waiting. |
| Signals | Unknown run consumes nothing. Early, unexpected and late rejections replay after the cursor moves. Changed delivery conflicts. Race two valid deliveries: only one advances. |
| Authority and recovery | Stale owner and stale attempt cannot commit. Kill before dispatch, after start, on both sides of a compound outcome and successor commit, and during restart. No silent takeover from heartbeat age. |
| Logs and wire | Reject wrong attempt, sequence gaps, out-of-budget frames, trailing bytes and unsupported effects. Check retained log order and limits separately from outcome. A pipe write alone is not a durable acknowledgment. |
| Interruption | Exercise crossed cancellation/terminal, deadline and grace expiry, bad frame, duplicate terminal, truncated pipe, nonzero exit and orphan helper. Never infer a terminal from process death. |
| Unsafe work | Kill before and after a witnessed external write. Zero versus one write, both `UNCERTAIN`. No automatic retry. An unresolved writer keeps its declared group blocked, including through restart. |
| Reconciliation | Require stopped runner and helpers, exact prior start, fence, ordered frames and terminal. Refuse partial, foreign, live or altered proof. Append the resolution; replay cannot create another successor. |
| Drain and pause | Draining an exact worker epoch finishes active attempts and takes no new work. Admission pause refuses new submissions but allows existing work to finish. Recovery-only takes no work. |
| Operator | Run, submit, start, worker, signal, cancel, inspect, confirmed logs and output, stop/drain, admission pause/resume, explicit takeover, resume and reconcile. Reject stale epochs. Reads never create a store, migrate history, leak data or advance work. |

### Additional profiles

Keep an inventory per profile. Unsupported requests fail before mutation;
a mandatory case cannot become optional to pass a build.

- **Managed writes:** direct activity only initially. Interrupt after intent,
  after destination commit and after control settlement before reply. Check
  independently that the business write and its receipt commit together.
  Missing evidence remains uncertain. Require verified settlement or a fenced
  negative decision from the destination. Neither settles the whole activity.
- **Interrupted retries and retirement:** prove explicit policy, stopped
  predecessor, backoff, budget, stable invocation, new attempt and fence.
  Retirement cannot invent an outcome or authorize a retry.
- **Schedules, webhooks, jobs and MCP:** separate profiles. Test duplicate
  triggers, binding to a revision, restart, overlap, schedule handoff,
  timezone boundaries and disclosure where applicable.
- **Lifecycle, installed services, provider deployment:** follow the release
  gates below. Distributed placement and failover require a later profile.

## Front-end delivery

Each SDK delivers a typed or idiomatic declaration API, descriptor compiler,
CLI, mapper, activity process, locked example and consumer guide. Compile the
same workflow in all five languages. Compare the plan and capability requests
before binding language-specific payloads. Feed each SDK valid and hostile
frames without an engine, then run the same public fixtures on **both**
engines: CLI, mapping, errors, cancellation, deadlines, logs, strict values,
timer restart, signal replay and uncertain work. Start with one language per
app; test mixed handlers separately before promising mixed packages.

| Front end | Initial implementation | Risk to prove |
| --- | --- | --- |
| Rust | Use `wharfie-app`'s existing `App::run` without `wharfie-resident`. | Run on Blood with no Rust coordinator; retain the Node-free integrated Cargo path. |
| JS/TS | Keep `defineApp` and bundling. Build a new framed runner with cancel delivery and deadline handling. | The [bridge](../../experiments/rust-runtime/src/worker.rs) uses temporary files, a fixed watchdog and a separate direct-effect channel. Prove TS compilation, module locking, helper cleanup and rejection of dropped declarations. |
| Blood | Separate [`sdk/blood/`](../../sdk/blood/README.md) from the engine. Test Blood handlers on Rust first. | Binary framing without waiting for EOF; exact JSON, cooperative cancellation and compiler drift. |
| Go | `sdk/go/` binary with explicit mapper and typed handlers. | Preserve numeric spelling constraints, reject duplicate and unknown keys before decoding, keep helpers in the supervised group. |
| Python | `sdk/python/` with pinned isolated CPython, stdlib and locked pure-Python wheels first. | No user site or host imports. Reject nonfinite numbers, duplicate keys and native wheels. Verify redistribution rights and relocation. |

Start with Rust and a tiny Blood handler to exercise both directions of
independence. Add Go as the first unrelated native toolchain. Stage JS/TS
and Python interpreter packaging in parallel. Require an SDK-independent
test handler for engine qualification even after all five work.

## One-file distribution

Extend the JS/TS builder with an explicit portable mode consuming a prebuilt
engine per target: two engines × three targets, reused across language
builds. Prototype a Linux executable with a bounded, indexed payload of
descriptor, handler, dependencies and any required interpreter. Validate
offsets, lengths and digests before use. On macOS embed before signing, then
verify the final signature after relocation. Preserve direct all-Rust Cargo builds.
The existing [16 MiB native-program cap](../../src/packaging/revision/native-inputs.js)
cannot fit the [119 MB Node image](../../experiments/rust-runtime/README.md).
Specify independent compressed and expanded limits for portable payloads;
do not raise the legacy limit to accommodate them.

Separate three identities before shipping:

1. **Logical revision.** Follow [ADR 0008](decisions/0008-immutable-identity-spine.md)
   on target independence. Propose a versioned `wharfie:portable-revision:v1`
   domain over the target-free descriptor, language-specific source and
   dependency locks, engine choice, runtime and loader source locks, and
   protocol versions. Preserve the `wrv1_` syntax required by the
   [JS](../../src/contracts/application-revision.js) and [Rust](../../sdk/rust/src/protocol.rs)
   frame validators. Require explicit scheme selection, independent vectors
   and an ADR for that new preimage. An engine change changes the revision;
   re-signing does not. Preserve existing npm and self-executable identities.
2. **Target artifact.** Bind the build to verified engine, program and
   interpreter bytes, OS, CPU, libc and toolchain. Issue a new portable
   [package receipt](decisions/0030-versioned-application-package-receipt.md)
   with the revision scheme, capabilities, engine and actual target runtimes,
   rather than inventing `nodeVersion` for native apps. Hash final signed
   bytes into an external artifact record. Verify against trusted release
   metadata, never a self-reported embedded digest alone.
3. **Installation.** Bind the selected artifact and deployment settings to
   the correct app, engine and store. Never accept a matching logical revision
   as proof that an executable, data root or backup is interchangeable.

Verify extracted bytes before use. Test digest-keyed private caches under concurrent
first launch, interrupted extraction, symlink substitution, wrong ownership,
corruption, insufficient space and cleanup during use. Fail closed or
atomically replace from the sealed payload. Test on the oldest declared
glibc target with empty caches, no development tools, ambient interpreter or
network. Repeat with altered handler and runtime bytes. No silent engine fallback.

## Release and transition

- **CI:** preserve [existing checks](../guides/development-validation.md).
  At the planning baseline the [`build` aggregate](../../.github/workflows/ci.yml) excludes
  `node-free` and `rust-runtime`; [publication](../../.github/workflows/release-preview.yml)
  has separate dependencies. Add an always-running required-cell comparison
  to the merge gate, require `node-free` on every target and `rust-runtime`,
  and add an explicit qualification dependency before publishing portable
  candidates. Verify enforcement; job presence alone doesn't make a check
  required. Against the [historical
  22-job PR sample](../guides/development-validation.md#sharded-timing-for-305),
  report incremental runner minutes and critical path with cold and warm
  caches before making a lane required.
- **Coverage:** on PRs, run codec, driver controls and available engine smoke
  cases. Track experimental gaps separately until each milestone makes
  its cells mandatory. Before promotion run the deep cases per engine, wire
  cases per SDK and all ten packaged pairs per claimed target: Linux glibc
  x64 first, then Linux arm64 and macOS arm64 (30 cells). Reuse verified
  builds by digest. Reject missing, duplicate, skipped, timed-out, stale or
  unexpectedly unsupported results against a reviewed inventory. Bind
  evidence to candidate SHA, suite digest, toolchain, platform, artifact,
  engine, SDK, profile, case and seed. Keep redacted replay recipes.
- **Same-engine lifecycle:** exercise A → B → A with intervening work.
  Preflight both real readers on isolated copies including retained retries.
  Pause admission, settle work, drain, stop and verify a cold backup.
  Recheck paused generation, revision, authority, schedule reset decisions
  and quiescence in the handoff transaction. Interrupt on each side; recover
  the selected job without silently reversing a committed switch. Require a
  new epoch, pinned histories and stale-owner refusal. Restore to an absent
  root with source fenced; reject foreign, incomplete or incompatible copies.
  Prove systemd and launchd separately.
- **Rust preview support:** before advertising any Rust support in a preview,
  verify the SDK and builder together from a clean external consumer project,
  run the relocated package on every claimed target and pass recovery,
  update, rollback and a 48-hour service soak. [ADR 0051](decisions/0051-rust-application-authoring.md#consequences)
  and the [preview release guide](../guides/preview-release.md#check-the-0021-candidate)
  require this even when service support is not separately advertised.
- **Deployment:** the [remote controller](../../src/deployment/single-node-remote-exec.js)
  expects Node guest operations such as `coordinator inspect` that Rust
  doesn't expose. Define a versioned guest contract for inspection, takeover,
  drain, update and rollback before reusing provider adapters. Prove it on
  both engines. For an advertised service require a clean external consumer,
  crash recovery, update, rollback and the [48-hour service proof](decisions/0051-rust-application-authoring.md#consequences).
  For each advertised provider run [live acceptance](../guides/live-deployment-acceptance.md)
  and the [48-hour soak](../guides/operational-soak.md) on that candidate
  (192/192 workflows at the default cadence). Distinguish an external
  controller from actual self-deployment.
- **Changing engines:** choose explicitly at build time. Keep legacy Node apps pinned to
  their release and roots. For a fresh cutover pause triggers and submissions,
  finish or reconcile all work, verify backup and old binary, fence the old
  owner and establish a reviewed schedule/input boundary before admitting
  traffic to the new store. A fresh root has no old deduplication receipts,
  but app ID plus request name can reproduce a run ID. Partition destination
  keys, fence delayed deliveries, record each last admitted schedule slot and
  start strictly after it. Test refusal with unresolved work and a second
  owner. Don't replay old requests or enable both schedulers. If continuity of
  business data or receipts is required, stay on the old engine pending a
  separately specified migration. After any new write, rollback requires a
  new reconciliation decision; switching code never undoes external effects.
- **Changing defaults:** reconsider the builder default only after a separate decision with evidence
  for every advertised capability, operator parity, recovery, packaging and
  support for old apps. No automatic host switch or end-of-life date here.

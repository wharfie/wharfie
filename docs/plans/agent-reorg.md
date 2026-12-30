# One cutover for an agent-developed Wharfie

**Decision proposed:** pause development informally, pin `master`, and ship
one reorganization **and** structural refactor in one PR. Merge the whole
tested tree or abandon it. Commits inside the PR give reviewers checkpoints;
none becomes an intermediate supported layout. **Planning only.** The
reference tree is `05b1d3915630235d207de7b572617c43209ae873`. The move
sheet also passed a second check on `8ff96b76` after the builder changes.

The unit of ownership is a decision: rejecting a signal, upgrading a service,
classifying provider status. An agent should be able to change one decision,
its tests and its guide without editing a shared catalog or loading the
entire runtime. Keep the few things that must stay together: transactional
authority, the service lock, each CLI's command order and the crash runner.

| For | Open |
| --- | --- |
| Integrator doing the move | [Ordered source and test rules](agent-reorg-map.md) — all 980 tracked paths under `src/` and `test/` |
| Agent taking a work assignment | [Work assignments](#work-assignments) and the relevant contract below |
| Reviewer deciding whether to merge | [Cutover checks and commands](agent-reorg-checks.md) |
| Someone challenging a choice | [Measurements, source locations and negative controls](agent-reorg-evidence.md) |

## What the new tree buys an agent

Keep `bin/wharfie`, `wharfie.app.js`, `src/cli/entry.js`, `src/{app,single-node-deployment}.{js,d.ts}`,
the root package, `packages/aws` and existing public Rust crates. Replace
`src/core/{runtime,lib,resources,actors}` with the following private domains.
Paths below are **after** paths unless explicitly marked old.

| Under `src/` | Owns | May directly depend on (besides itself) |
| --- | --- | --- |
| `contracts/` | Canonical values, identities, manifests, protocol and asset descriptions; no I/O | No other product domain |
| `host/` | OS, SEA and optional-module access, bounded subprocess and document I/O | contracts |
| `storage/` | Clients, configuration, holder lock, routed reads, payload stores | contracts, host |
| `packaging/bundle/` | Build one function and resolve its frozen dependencies | contracts, host, storage |
| `ledger/` | Durable records, transactions, replay, scheduling, destination tables | contracts, host, storage |
| `application-state/` | Open/readiness, snapshots, checkpoint and recovery orchestration | contracts, host, storage, ledger |
| `execution/` | Workers, batch, attempts, continuations, effects | contracts, host, storage, ledger; `app-runs.js` may use `packaging/bundle/function-resource.js` |
| `service/` | Resident, owner IPC, admission, control-store lifetime and systemd | contracts, host, storage, ledger, application-state, execution |
| `deployment/` | Single-node journal, SSH, remote operations and AWS/Hetzner drivers | contracts, host, ledger, service |
| `operator/` | Shared operation and command factories, projections, opt-in MCP | contracts, host, storage, ledger, application-state, execution, service, deployment |
| `cli/packaged/` | Embedded operator, private ledger-service entry, developer dispatch | contracts, host, application-state, service, deployment, operator |
| `packaging/` except `bundle/` | Compile revision, prepare inputs, build and sign executable | contracts, host, storage, bundle, execution, service, deployment, operator; only `builds/actor-system.js` imports `cli/packaged/index.js` for `run()` |
| `cli/` except `packaged/` | Source `app` and `ops` mounts | contracts, host, storage, operator, packaging |
| Public app and deployment entries | Re-export public types and implement public calls | contracts, host, execution, deployment; source app lazily loads revision preparation |

These are **direct** edges. No transitive permission, catch-all `shared/`,
barrel per domain, automatic command discovery, new npm workspace or internal
compatibility tree. Only `cli` and `operator` use Commander. No production
edge to tests, quarantine or experiments. Enforce the table for imports,
re-exports, dynamic module loads and types. Reject eager module cycles and
cross-domain cycles; report type-only and lazy cycles separately, with no new
ones. Check generated program inputs as their own graphs: the two builders'
lazy `new URL` references to `src/app.js` supply an alias to the **output**
program, never a runtime back-import into the bundler.

### Make those edges real before parallel work

The mechanical map exposes five reverse import sites and eight reverse JSDoc
sites on the reference tree. Resolve them once, in the integration checkout:

1. `packaging/inputs/prepare.js` and `app.js` use the same shorthand
   implementation from `contracts/define-app.js`. Preserve the public export.
   `app.js` still loads `packaging/revision/{load-app,compile-application-revision}.js`
   only on the source path. The low-level bundle subtree keeps sealed source
   execution working without importing authoring, signing or CLI code. Keep
   `verifyRuntime()` before **and** after the attempt, including double failures.
2. Move `PreparedApplicationRevision` beside the revision contract,
   `ManifestActivityExecution` beside `execution/app-runs.js` and
   `ManifestScheduleBinding` beside the schedule definition. Repoint both
   producers and consumers; retain checked signatures, handles and cleanup.
3. `service/{durable-activity-host,resident-activity-worker}.js` use
   `EXECUTION_LEDGER_CANCEL_OWNER_COMMAND` from `service/local-owner-command.js`.
   Move `recoverStoppedManagedEffectsAtOperatorBoundary` and its competing
   authority helpers into `execution/stopped-effect-recovery.js` for resident
   and operator. Move the component-frame forwarding mock with the binding.
4. Put `sendResidentAdmissionChange` in `service/local-admission-client.js`
   for the drain and operator, including exact session, version and receipt
   checks. Move inspection/takeover document builders, validators and byte
   limits from `operator/coordinator-authority-command.js` into
   `ledger/coordinator-authority-documents.js` for `deployment/single-node-remote-exec.js`.
   The store open and takeover stay in the command.
5. Break the existing barrier → admission → activation → barrier cycle.
   Put `assertLocalApplicationActivationTransitionId` and its prefix in
   `ledger/records/activation-identity.js`, the barrier snapshot type beside
   its record, and deterministic service ID creation/validation in
   `ledger/records/service-identity.js` for ready-work, directory and lifecycle.
   Keep random session creation and writes in lifecycle. No extra imports
   into `storage/lmdb-holder-lock.js`.

## One integration branch

1. **Before announcing:** line up Linux, macOS, Lima and hosted proof capacity;
   choose the integrator, a freeze end time and the emergency stop contact.
   Check open PRs again, including any overlapping builder work,
   releases, recovery runs and active soak harnesses. Finish or park each
   with owner, base, tip, intent and test list. Keep pinned campaigns on
   their original harness. Don't start a cutover across an unresolved release.
2. **Freeze:** announce “Stop starting old-tree agents, merging and releasing
   until the integrator posts the new SHA or cancels.” Drain in-flight writes.
   Fetch and pin **F** = full `origin/master` SHA. Create clean, separate
   baseline and PR worktrees from F. Capture the [baseline](agent-reorg-checks.md)
   on F. A red or missing required baseline blocks the move.
3. **Integrator, serial:** commit the characterization probes, layout checker,
   freeze manifest and deterministic codemod. Then commit path moves alone;
   then reference/config repairs. Re-run the transform on F independently
   and compare tree hashes. Keep unrelated formatting out. The repaired
   mechanical commit **M** must pass mapped inventory, graph equivalence,
   tests, coverage, types, package and installed CLI smoke. Allow only the
   named pre-extraction edges and existing cycle here.
4. **Integrator, still serial:** land the edge repairs above, split the mixed
   namespace test, establish the breakpoint inventory and reserve shared
   signatures. Recheck the graph without temporary allowances, run affected
   suites, and pin **P**. All parallel writers start from this **same** commit.
   M and P are review points inside this PR, never bases for feature work.
5. **Parallel extraction:** issue the write sets below in isolated worktrees.
   Integrate their commits in table order, applying any paired shared-file
   patches at the same time. Record the tree after each integration and rerun
   affected checks. Finish with a clean checkout of **H**, the final candidate,
   and run the [full merge gates](agent-reorg-checks.md). No partial merge.

### Work assignments

Each row has one writer. Include only matching domain tests, new private
fixtures and the named guide leaves. An owner splits a monolith before
subdividing work. Proof and documentation owners do not edit product files.

| Order | Writer and exclusive paths from P | Return |
| --- | --- | --- |
| 1 | Ledger: `src/ledger/execution-ledger.js`, new `src/ledger/execution/`, `test/ledger/execution-ledger*`, new `test/ledger/execution/` | Method, transaction, replay and fault-site correspondence |
| 2 | Service: `src/service/systemd/`, `test/service/systemd/` | Locked operation traces, open counts, injected failure results |
| 3 | Operator: `src/operator/`, `src/cli/{cmds,packaged}/`, `test/operator/`, `test/cli/{cmds,packaged}/` | Host transcript comparison, identity and disclosure probes |
| 4 | Rust: `sdk/rust/`, `experiments/rust-runtime/` excluding lockfiles | Reviewed lockfile patches, selected binaries, fixture and bridge results |
| 5 | SEA: `scripts/verify-package-sea.js`, new `scripts/packaging/sea/` except `breakpoints.js`, `test/scripts/{package-sea-*,validation-failure}.test.js` | Ordered matrix, installed fixture closure, per-case proof |
| 6 | Guides: `docs/guides/` except `development-validation.md`, `test/cli/docs*`, new `test/cli/docs/` | Anchor map, guide leaf tests, executable example checks |

**Integrator owns everything else**, especially all config/lockfiles,
CI/RWX, package and public roots, shared fixtures, `AGENTS.md`, domain cards,
freeze map, checker, `test/storage/lmdb-open-choke-point.test.js`,
`scripts/packaging/sea/breakpoints.js`, Linux fault hooks, deployment and
packaging locators. The Rust writer supplies both lock diffs for application
with the manifest changes. Each source writer supplies the breakpoint delta;
the integrator applies it and the SEA writer exercises the combined tree.

Handoff: `base P · commits · paths · old→new symbols/cases · shared-file
patches · exact commands/results/skips · unresolved risks`. Reject overlap,
stale bases and unowned edits. If a seam requires a behavior change, stop
that lane at its last green commit and redesign the seam on this PR. Do not
silently drop an extraction or loosen an assertion to hit the deadline.

## Extraction contracts

### Ledger: one writer, separate decisions

Keep `src/ledger/execution-ledger.js` as the factory and export surface. Its
51-method object, error identities and private `EXECUTION_LEDGER_STORE_SCOPES`
WeakMap survive. Bind families per factory invocation, including rebinding
coordinator authority. Never cache them per database. Extract in this order
under `src/ledger/execution/`, with one reviewable commit per family:

| Files | Responsibility and seam |
| --- | --- |
| `snapshots.js`, `cursors.js`, `signal-rules.js` | Pure codecs, projection validators, cursor versions and bounds; classify signals from the prior verified view |
| `fold.js`, `history.js` | One ordered `applyEvent` dispatcher over explicit event families. `foldAndVerifyRun` checks records, projections, receipts and bounded payloads via a reader. No clock, writes or adapter execution in the fold |
| `commit.js` | One private `transactionWrite`; bind fences, `appendTransition`, receipt lookup, `appendOrReplay` and conditional-failure classification. Supply named operations to handlers, never an unrestricted writer |
| `attempt-log.js`, `output.js`, `queries.js`, `ready-work.js` | Verify log chains, full run output, directory/history pages and repair. A ready row locates work; it grants no authority |
| `waits.js`, `admission.js`, `manual-attempts.js`, `workflow-activities.js` | Fire/deliver/cancel, run creation, claims and terminal/uncertain transitions. Share pure rules with replay, not a second event interpreter |
| `managed-effects.js`, `successors.js` | Request, start, settle, reconcile, retry authorization and terminal decisions. No inference of success from a destination receipt alone |

Pass only the needed read, publication, clock and commit capabilities. Keep
the head comparison, coordinator token, extra ownership/admission fences,
events, projections, locators and receipts in the same guarded write. Preserve
all **four** write paths: ordinary append, atomic successor authorization plus
creation, ready-work repair and attempt-log append. Preserve exact replay
before stale-authority classification, assignment epochs, schema 10,
destination identity v8, 512 frames, 16 unresolved effects and the 100-item
single-table transaction bound. Overflow fails; never split a transaction.

**Worked seam:** `classifyWorkflowSignalDelivery` serves planning and replay.
Wrong wait or undeclared → unexpected; passed or closed → late; future →
early. Rejection advances history, not the cursor. Acceptance consumes once.
Keep delivery uniqueness, digest binding and retry bounds. An exact retry
returns its stored winner; changed input conflicts. Test forged but rehashed
history, missing receipt, racing writers, dropped acknowledgement and reopen.

### Installed service: keep the critical section intact

`service/systemd/systemd-user-service-manager.js` keeps the factory, context,
kernel lock, **all five** reviewed control opens (four read-only), suspension,
deadlines and `finally` cleanup. Keep `withLockedActivation` and
`withLockedStatus` callback-scoped; await the confirmed coordinator
compare-and-swap before unlocking. A prior SSH status cannot authorize a write.

- Extract `release-files.js` and `purge-files.js` first, then `observation.js`
  for bounded reads and `status.js` to classify **one** snapshot. No creating
  state on read, repair during status, or inferring ownership from health.
- `unit-driver.js` verifies exact bytes, owner, mode, links, loaded unit and
  physical convergence. Suspend DB access around systemctl stop/start while
  holding the service lock. Revalidate after waits.
- `upgrade.js` orchestrates install, update, rollback and recovery inside
  the manager callback with the existing activation and drain modules.
  Preserve selected releases, admission version, schedule reset set and
  resumable phase. Never undo a later manual pause. `removal.js` separates
  prune protection, uninstall retaining data, and confirmed quiescent purge
  including interrupted cleanup. No escaped DB handles or lock tokens.
- Split the manager tests by those decisions with a private fixture. Race
  takeover against update, fail after selection before receipt, restart and
  retry. Retain exact read-only, routing and holder-lock checks.

### Commands: share policy, retain two hosts

Keep explicit ordered mounts at `cli/entry.js` and `cli/packaged/{index,with-mcp}.js`.
Build fresh commands per invocation. Group mount options by family, collapse
pass-through wrappers and inject only the loader, identity, output and process
hooks that family needs. Pull inspection, cancellation, run recovery, effect
reconciliation and successor retry out of `operator/execution-ledger-operator.js`
into `operator/operations/`; leave `createExecutionLedgerOperatorCommands`
as explicit composition. Separate workflow start/receipt and reserved stdout
from Commander so MCP uses the same policy without mounting the CLI.

- Source `ops` uses sealed `--dir` where required, manifest ID for list and
  explicit app ID for logs/output. Packaged uses lazy verified embedded identity
  and local mutation ownership. Keep app-scoped historical reads distinct
  from revision-sensitive actions. Require local ownership before coordinator
  authority, unwind in reverse; no second acquisition on an owner request.
- Preserve internal runtime dispatch before argv, `<app> wharfie …` versus
  developer argv, foreground `run` versus `start`, and opt-in MCP. Compare
  help order, flags, errors, stdout/stderr, stdin, JSON and exit status.
- Keep redacted inspection/status separate from raw logs/output.
  `--confirm-sensitive-output` precedes resolution and store access even
  with `--json`. Preserve page integrity, escaped UTF-8 bounds, safe terminal
  rendering and no partial output. Foreground named results have their own
  disclosure contract. Test a throwing resolver, control text and a sentinel.

### SEA verifier: preserve each failure point

Keep `scripts/verify-package-sea.js` as the one ordered runner with watchdog,
Node check, cleanup and combined failures. Move installed fixtures, store
helpers, child/inspector control and evidence reads to `scripts/packaging/sea/`,
then split `effects`, `settlement`, `reconciliation`, `successors`, `workflow`,
`timer-signal` and `schedule` scenarios. Give each the installed root,
relocated executable, private directory, owned children and deadline. Keep
existing invoked script paths. The [fault contract](agent-reorg-checks.md#fault-sites)
is mandatory for **every** extraction that moves a stop.

### Supported Rust fixtures

Move `experiments/rust-runtime/apps/` → `sdk/rust/apps/` as the existing
unpublished `resident-apps` member. Its three path dependencies become
`../examples/steady-file`, `..`, `../resident`. Remove `apps` from the bridge
workspace, retain its workspace root and profiles. Reconcile **both** locks
offline under Rust 1.100.1; review each resolution and feature change.

Rename only `apps/src/bin/steady-file/` to `fixture-steady-file/` and update
`CARGO_BIN_EXE_fixture-steady-file`, `paired.py`'s native selection and SDK
manifest argument. Keep user-facing `steady-file`, app IDs and the two
`steady-file-rs` builds isolated by target directory. Update `identity.test.mjs`
imports, zones path (`../resident/src/zones.txt`), explicit CI working dirs,
format globs, `CARGO_TARGET_DIR` and SDK consumer paths. Keep supported
fixtures on their default feature set in dedicated runs, separate from the
SDK all-feature pass. No JS bridge build script in the supported workspace.
Keep `experiments/{rust-runtime,builders}` experimental. Do not change the
host/store distinction or release criteria in [ADR 0051](../architecture/decisions/0051-rust-application-authoring.md).

## Daily workflow after the merge

Add a root `AGENTS.md` of at most 60 lines: setup, how to find a task,
test command, dependency rule and when to run a packaged proof. Keep one
short `docs/agents/<domain>.md` per domain with invariants, callers, nearest
suites and failure modes. **No instructions under `src/`**: filenames and
bytes there affect revision identity. New ordinary features follow the
convention without editing the map, root instructions or a central registry.

Mirror each logical source domain under `test/<domain>/`, use `test/recovery/`
for cross-domain deaths, and task-private fixtures beside their cases.
For JS run `npm test -- --runInBand --runTestsByPath test/<domain>/<name>.test.js`
then `node scripts/check-layout.js`. Keep runnable script entry names at
`scripts/`; new internal helpers go below `scripts/<domain>/`.

Keep existing guide URLs and heading anchors, including `src/cli/README.md`
and the docs site redirects. Split `cli-reference.md` into linked task pages
under `docs/guides/cli/`; keep `rust-applications.md` and `rust-operations.md`
as hubs for `docs/guides/rust/{settings,triggers,mcp,health,upgrade}.md`.
Keep the first Rust and JSON code fences in place for `tests/consumer.py`.
Split `test/cli/docs-command-surface.test.js` into task suites under
`test/cli/docs/`; retain the release runbook's `publishedVersion` and global
stale-claim scan at the old path. Scan hubs **and** leaves; positive examples
must exist on the right leaf and resolve against the real host.

**Usability gate:** run the same four read-only tasks on F and H with fresh
agents, using only the checkout and the task wording. Ask for the decision,
nearest test, guide, wider proof and proposed write set. Record files and
bytes opened before the first correct answer; count shared paths across
pairs of write sets. On H require four correct routes via the root plus one
domain card each, lower median bytes opened, and zero shared edits for these
four ordinary changes. Do not supply the answer key or the old map.

| Task | First decision to open | Nearest proof | Guide leaf |
| --- | --- | --- | --- |
| Reject a signal | `ledger/execution/signal-rules.js` and `waits.js` | `test/ledger/execution-ledger-workflow-lifecycle.test.js`, continuation and signal command | `cli/signals.md` |
| Upgrade an installed service | `service/systemd/upgrade.js` | `test/service/systemd/upgrade.test.js`, remote drain update/restore | `cli/service.md` |
| Change deployment status | `deployment/single-node-deployment-status.js`, provider status and remote observation | `test/deployment/single-node-deployment-status.test.js`, `test/cli/cmds/deployment-command.test.js` | `cli/deployment-status.md` |
| Rust schedule health | `sdk/rust/resident/src/ledger/triggers/health.rs`, `src/trigger_status.rs` in that crate | `triggers/tests/health.rs`, `sdk/rust/apps/tests/native/health.rs` | `rust/health.md` |

## Merge, abort or revert

One integrator verifies `master == F`, all [gates](agent-reorg-checks.md)
on H, a clean tree and a reviewed diff by invariant. If master moves, a
required proof is unavailable, the map loses a case or the freeze expires,
stop. Fix and rerun on the same PR while the freeze holds; otherwise cancel
the attempt, release the freeze and rebaseline before any retry.

Squash-merge once, preserving internal commit references and the manifest
in the PR evidence. Before unfreezing, compare merged and tested tree IDs,
run master CI/RWX and repeat clean install, layout, discovery and public
smoke. On regression revert the entire squash, verify the restored tree
against F and rerun the affected checks. No tag, artifact relabeling, store
rewrite or release as part of cutover.

Announce the verified SHA and map. End old sessions; give each parked task
a fresh checkout and instructions. Translate only its feature delta and tests
through the map, place new files deliberately, and rerun its commands. Never
merge a pre-freeze tree wholesale: Git cannot route a new file from a
directory split across multiple domains.

# Wharfie project charter

**Status:** experimental single-host preview · **Last updated:** 2027-01-01

## One sentence

Wharfie turns an ordinary TypeScript, JavaScript or Rust CLI into a portable executable that can run locally or become a durable, observable service on trusted machines.

## What works today

The [published preview](ROADMAP.md#release-state) operates on one trusted
host. The [Node builder](docs/guides/installation.md) packages JS/TS and
compiled programs. [Cargo](docs/guides/rust-applications.md) can build a
Rust app and its workflow engine without Node. Both support local work,
scheduled runs and Linux user services. The Rust executable can also install
a [macOS login worker](docs/guides/rust/upgrade.md#run-at-login-on-macos).
Each runtime has its own store and recovery commands.

The [release evidence](docs/guides/recipient-preview.md#release-evidence)
records what was exercised for each version. Rust is supported in source;
v0.0.20 verified Cargo result replay but didn't run the
[48-hour Rust service test](docs/architecture/decisions/0051-rust-application-authoring.md#consequences).
The trusted-node work below describes the design and
[one-host experiments](docs/guides/trusted-node-proof.md).
Automatic failover between machines is still a goal.

## Why Wharfie exists

LLMs make it cheap to express intent as working local software. They do not make that software durable, deployable, observable, or safe to evolve. A useful program often ends with the coding session that created it, or has to be rewritten around containers, infrastructure definitions, schedulers, and a hosted control plane before it can continue unattended.

Wharfie closes that authoring-to-operation gap. It carries an operator-approved program beyond a laptop or chat session by preserving concrete, inspectable state:

- immutable application revisions;
- declared activities, workflows, schedules, and runtime capabilities;
- durable run and invocation state;
- attempts and externally visible effects;
- deployment, ownership, and node state; and
- operator decisions such as approvals, retries, upgrades, and rollbacks.

Wharfie does not preserve an abstract "will" or a chat transcript. It preserves executable behavior and the legible history required to understand and evolve that behavior.

## Engine direction

**Policy from 2027-01-01: Node orchestration is maintenance-only.**
Maintain existing deployments, stores and recovery paths. Apply the
[maintenance rule](docs/architecture/dual-engine-plan.md#freeze-and-baseline)
to behavior, including changes through shared modules. JS/TS authoring,
activity adapters and transport, packaging and build tooling remain active.

New orchestration behavior starts in one versioned conformance suite and
targets two independent implementations, Rust and Blood. Under
[proposed ADR 0052](docs/architecture/decisions/0052-dual-engine-conformance.md),
authors would choose Rust, JS/TS, Blood, Go or Python independently of the
engine. The [delivery plan](docs/architecture/dual-engine-plan.md) describes
the proofs required. The [current hosts and defaults](#language-boundary)
still apply. A new default, data migration or retirement needs a separate decision.

## North-star experience

A developer should be able to:

1. Write a normal CLI in Rust, JS/TS, Blood, Go or Python and run it locally with ordinary argv, stdio, and exit semantics.
2. Mark named operations as durable activities and compose them into workflows or schedules.
3. Package the application as one executable with its runtime included. The target needs no separate language installation, container runtime, Kubernetes, or hosted orchestration service.
4. Give that executable credentials through a provider's normal credential chain and preview the narrow runtime substrate it needs.
5. Deploy it as a persistent service, close the laptop, and let the declared work continue.
6. Return later with the same executable to inspect revisions, runs, attempts, effects, logs, and node health; intervene when necessary; and upgrade or roll back explicitly.
7. Add trusted nodes when placement, capacity, or recovery requires them.

Local and single-node operation require no external Wharfie control plane. The distributed design fences explicit coordinator replacement with a linearizable durable authority record. Automatic replacement additionally requires a provider-certified renewal, failure-detection, epoch-transition, and transaction-fencing profile. The first certified profile is deliberately limited to single-Region, non-global DynamoDB. Its provider primitive, internal resident supervisor, deterministic validation, and disposable-table proof pass. Authority-bound history reconstruction, its retained admission/schedule-mutation quiescence barrier, provisioned replacement input, immutable execution-payload distribution, and a sealed LMDB application-state checkpoint transport are complete internal slices. Product activation and two-node recovery remain open. A later mesh milestone—not this provider profile—will validate worker and coordinator recovery across two nodes.

## Product model

- **Application:** the developer-owned CLI plus its declared operational behavior.
- **Front end:** the language tools for declaring an application, mapping arguments and implementing its CLI and activities.
- **Engine:** the implementation that owns durable state, scheduling, recovery and operator decisions for one installation.
- **Revision:** an immutable logical version of application behavior, configuration, and locked inputs. A revision owns target-specific artifacts, and runs pin the revision.
- **Artifact:** a content-addressed executable or component payload for one target that belongs to a revision. "One executable" means one file for the selected target, not one binary that runs on every platform.
- **Activity:** a named, serializable unit of work. This is the durable execution and placement boundary.
- **Workflow:** durable coordination of activity invocations.
- **Run:** one requested or triggered execution of application behavior.
- **Invocation:** one logical activity execution within a run, stable across retries.
- **Attempt:** one physical execution of an invocation under a lease and fencing token.
- **Effect:** an operation routed through Wharfie's managed effect API, recorded under a stable identity with declared and substantiated replay properties. It can be pure or externally visible.
- **Node:** a trusted machine enrolled in a deployment and authorized to run its permitted application revisions.
- **Coordinator:** the holder of the application's current durable epoch authority that schedules and reconciles work. Automatic replacement additionally requires a provider-certified renewal and fenced-replacement protocol.
- **Capability:** a portable resource, property, or semantic guarantee that a node or deployment can provide and an application or activity can require, such as application state, fenced control state, artifact storage, ingress, identity, or a hardware feature. Placement constraints are predicates over advertised capabilities.
- **Deployment:** the binding between an application revision, a deployment profile, fulfilled capabilities, and enrolled nodes.

These are the public concepts. Existing build-resource abstractions and provider helpers are private implementation material to reuse only where they support this model cleanly.

## Scope

Wharfie should provide:

- Rust, JS/TS, Blood, Go and Python authoring with one workflow model and a shared operator interface;
- a normal local CLI experience before any deployment is required;
- target-specific application executables with an explicit engine and all required runtime inputs;
- durable single-node execution with an inspectable run, invocation, attempt, and effect ledger;
- schedules, workflows, retries, cancellation, intervention, and recovery;
- a trusted-node mesh with explicit enrollment, capability-aware placement, and fenced leases;
- one authoritative, epoch-fenced coordinator initially, with durable state outside its process, deliberate confirmed replacement, and a path to automatic recovery;
- capability fulfillment for the finite substrate required to run Wharfie applications;
- standard plan, deploy, inspect, upgrade, rollback, and destroy operations under an explicit reserved operator namespace that cannot silently take over developer CLI commands; and
- machine-readable CLI output so humans, scripts, and coding agents can operate the same system.

The packaged command contract reserves one top-level word: `<app> wharfie
<command>`. Wharfie strips that word and dispatches the remainder to its bundled
operator CLI. Every other argv sequence belongs to the developer CLI, including
the old internal names `ctl`, `func`, and `infra`. Environment-selected bootstrap
is internal service wiring and takes precedence over interactive argv.

## Deliberate boundaries

Wharfie is not:

- a continuation of the v1 Athena/table framework;
- a general cloud infrastructure-as-code system;
- a trustless, Byzantine, or internet-scale peer-to-peer mesh;
- a hosted orchestration service requirement;
- a general application framework or build system for arbitrary languages;
- an agent framework, prompt store, or chat-session persistence layer; or
- a promise that arbitrary user code physically executes exactly once.

Breaking changes are expected during the preview. Document the compatibility
limits of each release, especially for retained work and backups. There is
no compatibility commitment to v1 or incidental internal APIs.

## Key semantics

### Trusted mesh and coordinator recovery

This section describes the Node runtime and its internal distributed
experiments. For a Cargo-built executable, see the Rust resident's
[local coordinator recovery procedure](docs/guides/rust-operations.md#recover-a-stopped-coordinator).

All enrolled nodes are trusted. The first distributed design has one coordinator that is authoritative at the durable-store boundary, not one irreplaceable coordinator machine. A partitioned process can continue believing it is leader and issuing messages, so correctness cannot depend on stopping stale processes. One durable authority record per application is co-located with its execution ledger. Initial acquisition and deliberate, caller-confirmed takeover are linearizable conditional transitions; takeover increments a monotonic epoch. The production operator path owns that confirmation, and control-store authoritative writers bind to the current tuple. New physical assignments carry its epoch, while each attempt additionally carries a per-invocation generation; storage rejects stale fencing values.

The repository now binds the production resident, direct durable-submission fallback, foreground execution, and direct mutating operator paths to the explicit authority state machine and execution-ledger transaction fence. Resident schedule-control writes consume that exact ledger token, while application-state writes use a separate destination-local adoption barrier and ordered control-store readiness protocol. New authority-bound admissions retain the exact admitting authority as durable provenance without changing their logical epoch-zero event fence. The internal replacement wrapper now closes or adopts a retained app-scoped monotonic execution-ledger barrier before two-pass history reconstruction, proves settled application-state history, selects an exact retained or durably hydrated snapshot replica, and only then performs ordinary application-state readiness preparation. It reopens only the exact closed predecessor after transport, readiness, and strong authority checks. Fresh manual, workflow, successor, and schedule decisions carry its exact `OPEN` generation, while exact committed replays remain readable during a close. This completes the bounded, explicit operator-confirmed replacement path and an internal automatic-replacement cutover composition; it does not establish public automatic failover, atomic cross-store handoff, arbitrary crash-time consistency, recovery after loss of every sealed copy, or multi-node recovery.

Diagnostic heartbeat timestamps are not leases, and their age never authorizes takeover. The generic database contract has no store-authoritative clock or expiry predicate, so Wharfie does not infer expiry from coordinator wall-clock fields or claim automatic failover from that contract.

[ADR 0037](docs/architecture/decisions/0037-single-region-dynamodb-rvn-coordinator-replacement.md) accepts one narrower provider design. In a single-Region DynamoDB table with no Global Tables replicas, the current owner renews its exact authority snapshot by advancing a Wharfie-owned record version number without a separate request receipt. A contender must strongly observe the exact unchanged snapshot across a full local monotonic window before attempting an exact-CAS epoch takeover. A fast clock, process pause, or aggressive interval can evict a live owner and cause availability churn. It cannot admit a stale protected DynamoDB commit: every authoritative ledger mutation still compares the stable active-authority tuple in the same transaction, and that transaction fence is the sole safety boundary.

The DynamoDB primitive and internal resident supervisor have deterministic and live disposable-table proof, including renewal through drain, observation-backed takeover, fail-closed authority loss, a delayed stale predecessor rejected after takeover, and a current successor mutation retained. Startup validates topology through the exact immutable DynamoDB data client, pins all later operations to the returned full table ARN and TableId, and matches a provisioning-supplied opaque `tableResourceId` before constructing authority. Managed credentials can refresh and retain access or fail closed, but they cannot silently redirect work to a same-named table; independently starting nodes must carry the same expected resource identity. Provisioning must still prevent table recreation or topology change after startup. [ADR 0038](docs/architecture/decisions/0038-authority-bound-replacement-reconstruction.md) adds complete verified history reconstruction, and [ADR 0039](docs/architecture/decisions/0039-retained-coordinator-quiescence-barrier.md) adds its retained same-table cutover. Missing barrier state is compatibility-open but fenced as exact absence; close, newer-authority adoption, and exact-authority reopen advance one permanent generation with stable request receipts. A scheduled prepared token carries the generation it observed, so close/reopen cannot admit it through an ABA. Failures before a retained reopen leave admissions closed, and a final strong authority assertion still gates the handler after reopen.

[ADR 0040](docs/architecture/decisions/0040-provisioned-replacement-input-and-payload-distribution.md) now retains the replacement scope in one strict, credential-free, content-addressed receipt. Its durable handoff artifact pins the application and current revision, the expected DynamoDB profile, adapter, Region, table name and `tableResourceId`, the payload store and distribution identity, and the exact normalized application-state destination. Paths, credentials, timers, account IDs, endpoints, and full ARNs remain independently configured rather than copied into the receipt. A local-first provider-neutral replicated payload store publishes and reads back verified immutable bytes before returning a ledger reference; a replacement fetches and hydrates only on true local absence, never to mask corruption. The reconstructed wrapper validates the receipt, ambient configuration, ledger, and exact payload-store object before topology or authority and reconstructs through that read-through boundary.

[ADR 0041](docs/architecture/decisions/0041-sealed-lmdb-application-state-snapshot-transport.md) advances the receipt to version 2 and adds the bounded internal application-state transport. Under settled exact application-state history and the exact durable `CLOSED` barrier, publication writes a marker and seals the whole physical LMDB store before reading its bounded `data.mdb`; every ordinary mutation in every namespace sharing that store then fails until exact selected retained activation removes the seal, while an unselected source remains sealed. The provider publication call is not trusted as evidence: exact immediate readback and a final authority-and-barrier-fenced central publication record are required. Replacement validates an exact retained copy or durably claims a truly absent store root, creates `lmdb` exclusively, and hard-links privately staged `data.mdb` before snapshot-scoped evidence makes hydration logically committed. A central create-or-exact-replay activation binds the transport, the exact current `CLOSED` replacement barrier and authority, a `wasr1` physical replica, and `RETAINED` or `HYDRATED` status before destination-local activation and ordinary readiness. LMDB roots should remain dedicated to one application even though the physical seal correctly fences all namespaces in a shared file.

The receipt, payload distribution, sealed snapshot transport, and [explicit successor-authority repair](docs/architecture/decisions/0042-successor-authority-partial-hydration-repair.md) for one stale incomplete hydration-recovery receipt are complete internal slices. The repair retains the old receipt unchanged, records one stable repair plus append-only exact-current authorizations, and remains resumable across another takeover without creating repair-of-repair.

The [trusted-node proof](docs/guides/trusted-node-proof.md) exercises grants,
placement, worker rejoin and coordinator replacement in separate processes
on one host. It uses a test client and local copies of payloads and snapshots.
The public Node resident still uses local LMDB. Cross-host authorization,
storage and service recovery, arbitrary crash-time consistency, loss of all
sealed copies and multi-Region behavior remain open. Other providers and a
later peer-quorum store need their own certified profile.

### Committed outcomes and effects

An invocation has at most one authoritative terminal outcome; once resolved, it has exactly one. Retryable runnable work uses at-least-once dispatch and can have overlapping physical attempts around failures. Only the current fenced attempt can commit Wharfie-managed state.

Wharfie can make an external exactly-once claim only for operations routed through a managed effect adapter whose destination atomically enforces the effect identity with the business mutation. Managed operations declare substantiated properties such as `pure`, `idempotent`, or `transactional`; without a supported replay guarantee they are `unsafe`. These properties need not be mutually exclusive. Direct SDK calls from trusted in-process code are unmanaged. An in-process handler therefore defaults to `unsafe` after it begins unless its author opts into a substantiated replay-safe contract. An interrupted unsafe operation puts its invocation into a durable, blocked `uncertain` state; reconciliation must establish its result or create a distinct compensating invocation, never silently retry it or rewrite an already committed outcome.

### Capability fulfillment

Applications declare portable needs. Deployment profiles map those needs to AWS, another provider, SSH-accessible hosts, or local resources. Wharfie creates and reconciles only resources that implement first-class Wharfie capabilities. Provider-native application infrastructure remains application code or external IaC.

Provisioning must use normal credential chains, preview mutations, distinguish managed resources from external references, record ownership receipts, bootstrap narrowly scoped runtime identities, and destroy only resources Wharfie owns.

### Language boundary

These are the current hosts. See [engine direction](#engine-direction) for
the proposed design.

TypeScript/JavaScript and [Rust](docs/guides/rust-applications.md) are first-class ways to write an application. Rust authors can implement the CLI, durable argument mapper and typed activities without writing JavaScript. Both paths use the same workflow definitions, revision pinning, fencing and rules for uncertain outcomes.

The [Node-free Rust resident](sdk/rust/resident) is a fully supported orchestration host. Cargo links the application, resident and SQLite into one executable without Node at build time or runtime. Node remains the default host for the package builder and supports mixed-language applications. Each host starts a fresh process for each native activity attempt over the versioned activity protocol. [ADR 0051](docs/architecture/decisions/0051-rust-application-authoring.md) defines host responsibilities and release criteria.

## Design principles

1. **Continuity over machinery.** The product is the smooth path from local CLI to durable service; SEA, cloud resources, and mesh coordination support that path.
2. **Local first, progressively durable.** A user should gain value before creating an account or deployment.
3. **One artifact, one operator surface.** The application executable should remain the primary way to run, deploy, inspect, and evolve itself.
4. **Explicit durable truth.** Revisions, authority epochs, renewals, attempts, effects, ownership, and operator actions are data, not inference from logs or heartbeat age.
5. **Honest failure semantics.** Prefer `uncertain` and reconciliation to a false exactly-once claim.
6. **Narrow portable abstractions.** Keep provider and language details behind finite contracts.
7. **Delete migration scaffolding.** Reuse good v2 code, but do not preserve obsolete concepts merely because they already exist.
8. **Agent legibility.** Deterministic builds, schemas, JSON output, small public concepts, and auditable state should make the system easy for both humans and coding agents to understand.

## Success test

Wharfie is worth building while it can answer yes to this question:

> Can someone create a small CLI in a coding session, deploy it durably to a clean cloud account in minutes, close the session, return later to understand exactly what happened, and safely evolve it without learning a second application architecture?

See [ROADMAP.md](ROADMAP.md) for the delivery sequence and [the architecture decision log](docs/architecture/decisions/README.md) for the decisions that constrain it.

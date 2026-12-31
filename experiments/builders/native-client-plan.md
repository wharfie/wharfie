# Make the native builder usable

**Proposal for [#359](https://github.com/wharfie/wharfie/issues/359), based on
`8ff96b76`.** Ship a named-host check first. An author with a locked
Wharfie Rust app installs one native `wharfie-builder`, gets a diagnostic
for a dirty edit and checks the fix. The laptop needs system OpenSSH, a
key and the app. No Wharfie checkout, Node, Python, Rust, Docker, cloud
account or local daemon. A trusted operator runs the Linux worker.

See the [candidate guide](candidate.md) for protocol 1 and the first
[registered layout](registered-check.md), Marginal's `mi` binary.
General project registration, public release and native executable
handoff below remain proposals. The original experiment uses
[the recorder](client/README.md) and [Python controller](remote.md).
The [hosted proof](https://github.com/wharfie/wharfie/actions/runs/52824108592)
uses both, a disposable image and a locked `count-words` app on SDK v0.0.19.

**Delivery order:** test the Rust features now. In parallel, build the
native client and host kit. First prove a native check against the existing
fixture in CI, then release a check-only preview for independently registered
apps. Add executable downloads after check recovery works. Measure speed
separately from installability.

## Ship the Rust features independently

The [v0.0.20 install](../../docs/guides/installation.md) supplies the
`wharfie` packager via npm or as a standalone Linux x64 download. Neither
installs `wharfie-builder` or updates `<app> wharfie` inside a compiled app.
The two new features belong to the Rust resident.

For a source trial, replace the two dependencies in the
[Rust guide](../../docs/guides/rust-applications.md#write-the-program)
with these pins on a trusted build machine. Regenerate the lock, verify
both resolved commits, rebuild and run the relocated app with a fresh
private `WHARFIE_DATA_ROOT`. Omit `features` for an app without MCP.
For existing data, follow the [upgrade and rollback procedure](../../docs/guides/rust-operations.md#upgrade-or-roll-back).

```toml
wharfie-app = { git = "https://github.com/wharfie/wharfie.git", rev = "8ff96b76ff917e7ffc2496e4b346b7ad3b1f986e" }
wharfie-resident = { git = "https://github.com/wharfie/wharfie.git", rev = "8ff96b76ff917e7ffc2496e4b346b7ad3b1f986e", features = ["mcp"] }
```

- [MCP usage](../../docs/guides/rust-operations.md#inspect-local-mcp-usage)
  (#412): call a declared tool with `WHARFIE_USAGE=1` on the server.
  Read `"$app" wharfie usage --since 7d --json` from the same private root.
  Check counts, errors and latency without payloads, default-off and purge.
- [Schedule health](../../docs/guides/rust-operations.md#find-a-schedule-that-keeps-failing)
  (#421): v0.0.20 has plain `trigger-status`. Make a schedule fail while
  `doctor` stays healthy. Verify `"$app" wharfie trigger-status --max-consecutive-failures 3`
  exits 2 at threshold, 0 after recovery and 1 on invalid input.

Use two external consumers, not the builder fixture. The current
[consumer test](../../sdk/rust/tests/consumer.py) uses local paths.
Repeat against the candidate commit and then the published Git tag with
fresh Cargo state. Follow [ADR 0051](../../docs/architecture/decisions/0051-rust-application-authoring.md#consequences)
for target, recovery, update, rollback and 48-hour soak evidence before claiming
preview support. Keep the normal [core release checks](../../docs/guides/preview-release.md).
Verify version pins in the packaged READMEs before tagging (v0.0.20
bundled v0.0.19 examples). After publication, verify the public downloads,
installation guide, Rust examples, roadmap and separately published site.

## 1. Freeze the interface and build installable candidates

Keep **every** existing recorder invocation offline, including `--host`,
`--remote`, `--for-dispatch`, `inspect` and `cancel`. Old plans and spools
never acquire network permission on upgrade. Give live jobs a new namespace,
policy and private state. No implicit placement, script from a checkout,
promotion of a recording, or fallback to another host or provider.

```sh
# Import operator-supplied data outside the project; probe without source.
wharfie-builder host import forge --profile "$HOME/forge.json" --identity "$HOME/.ssh/forge"
wharfie-builder host probe forge

# In the app. Planning is offline. The digest is optional for a fresh edit.
wharfie-builder ssh plan check --host forge --json
wharfie-builder ssh check --host forge --plan DIGEST --submission edit-1 --json
wharfie-builder ssh check --host forge --submission edit-2

# From another terminal, using the original private state, even after a lost reply.
wharfie-builder ssh inspect --submission edit-1
wharfie-builder ssh cancel --submission edit-2
```

Support `--help`, `--version` and listing outstanding jobs offline.
Require a caller-known ID. Print it and durably store the destination,
exact request bytes, digest and ID before transfer. Persist the attempt
as soon as it is known. A new edit needs a new ID. Reusing
an ID with different inputs fails; an exact retry inspects the original.
Wait by default with an overall deadline. Ctrl-C stops waiting and prints
the recovery command; only explicit cancellation requests a remote stop.
Show bounded diagnostics as they arrive. Define versioned JSON events
with ID, digest, attempt when known and one final result.
Keep human diagnostics separate. For checks reserve exit 0 for a validated
success, 2 for a validated compiler error, 3 for unresolved work and 1
for refusal or other failure. Require `complete`, one release and a
matching live check receipt with the actual Cargo outcome for 0 or 2.
Inspection can report historical state after receipt expiry without
certifying a pass.

Build locked release candidates for Apple silicon macOS and glibc Linux
x64 from one commit. Use an independent `builder-v…` prerelease and workflow:
[`v*` starts core publication](../../.github/workflows/release-preview.yml)
and the [core recipient](../../scripts/preview-recipient-download.js)
requires exactly six assets. Produce a manifest binding source commit,
versions, supported OS minima, protocol, clients, host bundle, locked starter
and checksums. Sign and notarize the Mac client before hashing. Attest
the final bytes and test normal launch after download. Record size,
startup, memory and linked dependencies against the recorder. No
publication from PR jobs. Rehearse checksum failure, installation,
upgrade, interrupted download and rollback before the first public preview.

## 2. Deliver a matched host and project

In parallel with the native transport, package the supervisor, its imports,
service definition, trusted recipe and image preparation tools. A fresh
Linux x64 host needs Python 3.9+, OpenSSH and local Docker. Follow the
[single-operator boundary](remote.md#register-forge): dedicated account, restricted key,
private persistent ledger, independent service restart and explicit limits.
Automate image preparation from pinned base and toolchain inputs without
requiring a host Rust installation. The disposable [Workerfile](Workerfile)
is not a distribution artifact.

Start with one registered project per service identity. Supply a locked
starter; also admit an independently authored project using the
[Rust guide](../../docs/guides/rust-applications.md#write-the-program).
For each, the operator:

1. Reviews `Cargo.toml` and `Cargo.lock` separately from edits. Support
   one package, one selected `src/main.rs` binary, `src/app.json` and
   nonignored Rust modules. Accept the guide's direct resident dependency
   without requiring the fixture's `resident` feature. Cover the `mcp`
   dependency feature. Reject unsupported workspaces, path overrides,
   private registries, extra assets, project build scripts and Cargo config.
   For a new app use the locked starter, or have the operator generate
   and return the lock on a trusted preparation machine before registration.
2. Fetches approved public dependencies from the locked graph in a separate
   preparation step, without private source, keys or project execution.
   Qualifies an offline, network-disabled check against the exact toolchain,
   image ID and optional read-only dev seed. The image must have the
   locked sources even for cold checks and release links. Never run Cargo
   on the laptop. Changing either Cargo file requires a new registration.
3. Exports a data-only profile binding placement, independently verified
   Ed25519 host key, endpoint, project and recipe digests, target, toolchain,
   isolation, slots, budgets, image and seed. Keep the controller private
   key local. On first import compare the fingerprint out of band. Test
   wrong pins, changed settings and incompatible versions before any upload.

The [Marginal pilot](marginal.md#register-marginal-itself) proposes a
second single-package layout: a registered binary path, explicit source
root and named compile-time assets. Qualify that recipe separately from
the guide's `src/main.rs` and `src/app.json` layout.

The host bundle must prepare dependencies with just the approved metadata
and a synthetic entry point. Document one-time `init`, forced-command
installation, supervised `serve`, profile export and source-free probe.
Support DNS or IPv4 and a dedicated noninteractive identity. Ignore user
SSH aliases and disable agents and forwarding. Diagnose unsupported key
setup before the first upload.

The [supervisor](supervisor.py) binds its ledger to the exact config.
On a lock, toolchain or image change, drain the old service, settle work
and bring up a new identity with a distinct profile. Keep old control
access, client and receipts through retention. Never silently redirect
outstanding IDs to the new host.

Use protocol 2 for registered projects. The [recorder](client/src/snapshot.rs)
compares parsed tables; [the worker](worker.py) compares both Cargo files
byte for byte. Even a trailing newline can pass one side and fail the other.
Bind the same file digests, selected package/bin/features, SDK commit,
target and dev/release profile in the plan, greeting, worker, Cargo output
checks and receipts. Keep the old fixture protocol as a regression control.
Test a different name, lock, SDK, feature set and diagnostic path; changing
only the name in the client is insufficient.

## 3. Prove the check from installed bytes

1. Port [SSH](host/placement.py), [exchange](remote.py) and
   [wire validation](dispatch.py) to Rust. First run the locked fixture
   against protocol 1. Compare packets and hashes across languages: exact
   request bytes and ordered compact manifest bytes are distinct. Enforce
   greeting, request and reply limits, timeouts, EOF and SSH exit status.
   Reject duplicate keys, truncation, stale replies and unsupported
   versions. Never silently downgrade the registered-project protocol.
2. In the new protocol, preview paths, sizes, exclusions, effective inputs,
   destination, bounds, rate and ten-minute expiry offline. Recheck the
   worktree and policy before committing the private snapshot. Send only
   staged blobs after verifying the full greeting on the same pinned
   connection. Revalidate on the host. Test zero upload on legacy commands,
   plan drift, links, case collisions or policy mismatch. On valid edits
   assert the exact transferred set excludes ignored files and private names.
3. Drive Cargo selectors, diagnostics and output paths from the approved
   recipe. Map binary, library and new-module errors to the submitted
   snapshot; identify stale locations after a new edit. Report bounded
   reasons for spanless failures, missing dependencies and linker errors
   without forwarding raw logs. Today the same E0599 under a different
   binary name becomes `worker-error` with no diagnostic.

Run the installed candidates on clean Mac and Linux clients with only
system SSH available, against a separate registered host. Require:

- Two independent linked Git worktrees with a trusted common Git directory
  (`WHARFIE_BUILDER_GIT_COMMON_DIR`), including a new module and deletion.
  Show the right path, line and error, then a freshly compiled fix.
  Prove overlap under a held Cargo lock and refusal at capacity.
- Drop the launch reply, restart the client and reconcile the same attempt.
  `unknown` is inconclusive. Never auto-resubmit. Persist a local cancel
  fence first, repeat cancellation by ID until acknowledged, and test late
  upload, a racing winner, daemon restart and host reboot. Check the
  ledger, stopped descendants, removed source and exactly one slot release.
  A `stopping` acknowledgement still holds capacity. A late cancel must
  report an already settled winner.
- Lose the **container creation** reply separately. A claim without
  a recorded container ID can strand the only slot. Use host-local
  inspection and reconciliation that fences old launchers, verifies the
  original engine, exact ownership, physical stop and source cleanup.
  Keep ambiguous claims held. An empty name lookup is insufficient.
- Exercise status, drain, revocation and upgrade with outstanding jobs.
  Preserve the original identity, profile and ledger for recovery. Never
  reset the database to change configuration. Prune settled local blobs
  without losing the recovery record. Verify host packet removal at
  settlement and check receipt expiry one day after the admission deadline.

Release a **check-only SSH preview** when a new operator and author can
repeat this with the distributed files and guide alone. Record versions,
digests, commands and outcomes. A successful fixture run alone is insufficient.

## 4. Add the executable handoff

```sh
# Proposed later, with a separate release recipe and explicit build permission.
mkdir -m 700 "$HOME/forge-out"
wharfie-builder ssh build --host forge --submission link-1 --output "$HOME/forge-out/my-app"
# Retry an interrupted transfer without linking again.
wharfie-builder ssh download --submission link-1 --output "$HOME/forge-out/my-app"
```

Preflight a new path in an owned 0700 directory outside the project before
launch. Port the [receiver](artifact/receive.py). Validate the live winning
attempt, recipe, 15-minute retention, size, digest, Linux x64 ELF and loader.
Stage privately, recheck the winner, directory and staged file, then publish
atomically without replacing a file. Test interruption, restart, upgrade,
symlink swaps, revocation, corruption, wrong target and expiry. Never execute
on the laptop or rebuild implicitly. Compare two independent links without
promising identical output. On clean compatible Linux verify the receipt
digest independently, run the actual downloaded CLI for both apps, check the
[revision](../../sdk/rust/resident/src/native/ids.rs) from the parsed manifest
and executable bytes, and replay with admissions paused. Include a passing
check with a failed link or invalid runtime manifest.

## Separate decisions

- **Performance:** on a separate controlled reference Mac, collect a local
  baseline and both remote modes on that same machine. Adapt the
  [paired measurements](latency/README.md) to time the installed native
  path including SSH. Use two worktrees and at least five warm pairs each
  for cold and seeded checks. Include observed idle, cancelled and failed
  launches. Compare p90 diagnostic ≤5 s, completion ≤10 s,
  ≥80% less laptop CPU and ≤$0.05 compute per useful edit against actual
  results. Only consider a warm lease if both modes miss latency or cost.
  Missing data or a CPU miss alone does not qualify. Keep loopback separate.
- **Serverless:** retain the intended `--remote` placement for later.
  [CodeBuild](serverless/README.md) remains offline until the two-provider
  proof, capability decision, approved image and authorization. Repeat
  acceptance on that placement before claiming parity. SSH needs no AWS.

# Cutover evidence: what a move must account for

Snapshot: `05b1d3915630235d207de7b572617c43209ae873`. Paths here are **before**
paths, relative to the repository. Refresh these measurements on the actual
freeze commit. This is a planning inventory, not a report of passing CI.

## How the plan was reconciled

Marginal run `e57b78f9-5366-43aa-947d-ab1426114947` used three parallel
`xhigh` reviewers with a 3,600-second budget. All produced documentation-only
commits on brief `cf1f2f4b`. Astra (`08da68fa`) supplied the invariant and
fault contracts. Opus (`0ce1d553`) supplied ordered move rules and identified
silent test-selection failures; its final report was truncated, so the
committed proposal was read directly. Neon (`ca4f181c`) supplied additional
import, fixture and host checks. The [plan](agent-reorg.md) resolves the
differences; none of the three alternative layouts is an execution branch.

- I expanded the [final rules](agent-reorg-map.md) against both `05b1d391`
  and `8ff96b76` (#466, builders and two workflows). Both cover all 980
  source/test paths with no empty rule expansion, normalized destination
  collision or ignored target. There are 772 renames and one doc retirement.
  The builder change touched neither tree. Do not treat either SHA as frozen.
- I projected local JS import, re-export, literal load, URL and JSDoc edges
  through the final rules. The rules separate the function bundler because
  `app-runs.js` consumes `function-resource.js`, while `local-app.js` consumes
  `app-runs.js`. Following the former's imports and types reached **17**
  would-be packaging files plus storage, host and contracts. They can sit
  below execution; no need for an unrestricted execution → packaging edge.
  The public app URLs in two builders are build inputs, not module imports.
  The five remaining reverse imports start in input preparation, durable
  activity host, resident worker, systemd drain and remote exec. The eight
  type references are four prepared-revision, two manifest-execution and
  two schedule-binding references. Check computed and generated paths too.
- The Rust kill test compares `completedActivities` to 2, but
  `sdk/rust/resident/src/ledger.rs:797–810` counts workflow steps before
  the cursor. This is a coverage gap, not evidence that a duplicate occurred.
  Count attempts directly as part of relocating the native proof.

## What agents contend over

Count one touch per file per commit in `git log -100 --format= --name-only
05b1d391`. The CLI reference (25), Rust application guide (19), Rust operations
guide (15), command/docs contract test (11), `native.rs` (11) and Node
execution ledger (9) are recurring shared edits. These are potential
collisions, not observed merge conflicts. Splitting only runtime code leaves
the highest-frequency edits centralized.

The tree has 1,680 tracked files, 425 JS files under `src/`, and 451
`test/**/*.test.js` paths. The latter is a source inventory; capture actual
Jest discovery, skipped and executed cases separately. Of the JS files, 188
are direct children of `src/core/runtime/`. Similarly 245 JS files are
direct children of `test/runtime/`. `git ls-tree -r --name-only 05b1d391`
is the inventory source. Use `git log --follow` on a specific file when a
rename makes older work hard to find.

## Which AWS code belongs together?

The `deployment-` prefix names **113** files in `src/core/runtime/`. Six are
inputs to all three internal esbuild graphs (source CLI, packaged operator,
packaged operator with MCP). Keep these six active:

```text
deployment-openssh-transport.js   deployment-ssh-host-key.js
deployment-ssh-identity.js        deployment-provider-scope.js
deployment-revision.js            deployment-profile.js
```

For example `providers/aws/single-node-apply.js` imports provider scope,
which imports deployment revision, which imports profile. The v1 public
authoring subpath is gone; those internal dependencies are real.

The **107** remaining files are a candidate closed group on this snapshot:
93 `deployment-aws-*.js` and 14 more `deployment-<name>.js`:

```text
artifact-stage   artifact-stager   control-bucket    control-store
control-table    controller        head              inspection
plan             resource-binding  resource-graph    service-health
service-health-contract            service-health-s3
```

I scanned tracked JS/MJS/CJS for local static imports and re-exports,
literal dynamic imports and requires, relative `new URL` paths and JSDoc
import types, then searched for the actual basenames in source and test
strings. No incoming active source edge appeared. The group references
21 files outside it, so keep access **from** historical code to active
modules. Discovery is asymmetric: a missing import edge alone cannot prove
a file is unused. Check generated entries, variable imports, mocks, scripts,
retained-storage proofs, packed installs and final bundle inputs separately.

I also bundled six entry points in a disposable copy with the pinned
dependencies installed offline. Using the esbuild options from
`scripts/verify-provider-boundary.js` (including the three external modules),
I compared sorted metafile inputs and output hashes, moved all 107 candidate
files out of `src/`, then rebuilt. All six comparisons matched:

| Entry | Inputs before and after |
| --- | ---: |
| `src/cli/entry.js` | 756 |
| `src/core/resources/builds/actor-system-cli/index.js` | 618 |
| `src/core/resources/builds/actor-system-cli/with-mcp.js` | 774 |
| `src/core/runtime/services/ledger-service-command.js` | 518 |
| `src/app.js` | 445 |
| `src/single-node-deployment.js` | 55 |

This is a controlled test of the quarantine alone, not the final refactor
or a generated executable. File removal can still change revision identity.

The group has **103 dedicated test suites**, three directly importing
fixtures, a fourth test-only helper and a mixed suite. Retain all of them:

- 90 `test/runtime/deployment-aws-*.test.js`. Five use path strings that
  a literal import scan misses: `authority`, `host-instance-credentials`,
  `invocation`, `lifecycle`, `operation-runner`. Check `jest.unstable_mockModule`
  and the corresponding actual import resolve to the same file.
- 13 `test/runtime/deployment-<name>.test.js`: the 14 names above except
  `inspection` and `service-health-contract`, plus `provider-contract`.
- Three `test/runtime/fixtures/deployment-aws-*.js` and their suites'
  `fixtures/iam-retries.js` helper. Keep the real child process launch
  resolving the moved child.
- `test/runtime/managed-namespaces.test.js` covers the old and current
  models together. Keep it as a cross-model contract, not a skipped legacy test.

The 107 files total 3,099,413 source bytes. The 93 alone account for
2,628,640 of 10,066,256 **unpacked** bytes in a pinned offline npm pack
of `05b1d391` (460 entries, 1,917,383 compressed bytes).
The measurement is not a compressed-download, dependency or executable-size
claim. Use the pack manifest, not subtraction, for the final result.

## Measured identity control

In a disposable archive of the package inputs at the snapshot, with Node
24.13.1 and npm 11.12.0, I ran `npm pack --ignore-scripts --offline --json`
before installing dependencies and extracted the tarball into a sibling
directory. After `npm ci --ignore-scripts --offline --no-audit --no-fund`
in the source copy, I called the source compiler's `createRuntimeInput()`
on both trees. Both returned `wharfie-runtime-v1` with digest
`9j11SXpiNpL001FQ9XYwoLcH6pN2meyKb25QPhqjdKA`.

Two negative controls **each changed the digest**: renaming only
`src/core/runtime/deployment-aws-authority.js` in the extracted package,
then undoing the rename and adding only `src/cli/AGENTS.md` with `probe\n`.
Keep navigation documents outside the runtime tree. This probes the runtime
input descriptor; it does not exercise a full clean install, self-package,
or an upgrade. Compare the two new trees to each other, never to a hard-coded
old digest.

## Extraction seams verified in the current implementation

The ranges are navigation aids, not cut-and-paste boundaries. I inspected
function declarations and their lexical references. “Captures” here counts
distinct bindings from the enclosing factory, after grouping the functions;
module-level symbols and library imports are additional dependencies.

| Old file / lines | Cohesive group | Constraint on extraction |
| --- | --- | --- |
| `src/core/lib/db/tables/execution-ledger.js:995–1622` | Workflow wait, timer and signal snapshots | Eleven helpers, no factory captures. Retain exact validation, identities and ordering. |
| Same, `1918–2329` | Directory and ready-work page codecs | Ten helpers, no factory captures. Preserve canonical bytes, scope checks, bounds and both cursor versions. |
| Same, `23036–23324` | Listing and verification | Four functions need `db`, `now`, `resolvedTableName`, `payloadStore`, `readVerifiedRun`. `rebuildRun` also needs workload observation. |
| Same, `23586–24239` | Attempt logs | Eight functions; seven captures. Supply the fenced write function, not a new writer. Preserve full-chain verification and exact replay. |
| Same, `14527–15153` | Fire timer / deliver signal | Eight captures. Replay an existing receipt before classifying a stale writer. Verify early, wrong, late and repeated delivery. |
| Same, `5890–10086` | Apply event and fold | Four functions reference 63 other module bindings. Extract records, validators and pure decisions first. Keep one ordered fold and cross-projection checks. |
| `src/core/runtime/services/systemd-user-service-manager.js:797–1140,1234–1876` | Purge filesystem primitives and immutable release reads | No factory captures; the top-level purge operation itself depends on 18 captured bindings. Keep mutation ordering and the lock in the operator. |
| `scripts/verify-package-sea.js:594–889,890–2076,3312–3881` | Resident lifecycle, installed-store fixtures and debugger helpers | Split these before crash scenarios. Each scenario still runs against the relocated executable and its exact installed sources. |

Preserve the **51-method** object at `execution-ledger.js:24503` and the
module-private `EXECUTION_LEDGER_STORE_SCOPES` binding. There is one raw
`db.transactionWrite` in the factory (`11529`). Its wrapper has four
distinct call sites: ordinary append (`13206`), successor authorization
(`15663`), ready-work repair (`23000`) and log append (`24157`). Testing
only the normal append misses three paths. Check stale authority and extra
transaction conditions at each path; never turn a coordinator check into
a separate pre-write read.

## Traps an import rewrite won't fix

1. **Runtime identity.** `src/cli/app/compile-application-revision.js:39,78,2091`
   computes its root by depth and hashes paths and bytes under `src/`,
   `package.json` and `bin/wharfie`, except three named READMEs. An unshipped
   file under `src/` can split checkout and installed identity. A rename can
   legitimately change a new revision. Compare checkout vs clean install
   **at the same SHA** and old vs new behavior separately. Keep historical
   records pinned to their original revision; do not normalize digests away.
2. **Packaging.** `package.json#files` and `scripts/package-verification.js:185`
   both enumerate runtime roots. `src/cli/app/installed-wharfie-self-package.js:271`
   checks the literal `main`. `src/app.js:251` loads two path constants.
   `src/core/resources/builds/actor-system.js:355` constructs operator and
   service paths; `sea-build.js` and `function-resource.js` resolve `app.js`
   lazily. `core-runtime-dependencies.js` loads the embedded LMDB lock.
   `src/core/lib/code-execution/worker.js` uses both a text loader and
   `require.resolve('./runner.worker.js')`. Check the generated executable
   outside the source checkout. The root `.gitignore` ignores `build` at
   any depth; verify tracked paths with a clean checkout.
3. **Crash coverage.** There are 31 literal `sourceSuffix` declarations in
   `scripts/verify-package-sea.js`, eight for the ledger. Also inspect
   `scripts/verify-systemd-user-service-linux.js` and
   `test/runtime/resources/sea-build.test.js`. A match is not sufficient:
   the breakpoint at `verify-package-sea.js:128–134` deliberately selects
   occurrence two of `const reconciliation = {`. Preserve the operation
   and the side of the write where the debugger pauses. The LMDB probe at
   `application-state-snapshot-lmdb.js:5009` launches its own module.
4. **Discovery.** `test/ci-jest.js:399` and
   `test/scripts/ci-workflow.test.js:95` assert the coverage glob, and the
   merge checks exact source paths per shard. Use `[jest-parity]` in the PR
   body to compare both shards with an unsharded run at the same SHA.
   Separately compare mapped before/after suites and assertions. Inspect the
   LMDB source scanner in `test/db/lmdb-open-choke-point.test.js`, the four
   TypeScript programs, and explicit test lists in `package.json`.
5. **Non-JS callers.** `scripts/soak-controller/gate.mjs` loads two names
   under `/opt/wharfie-soak/harness/scripts/`; `check_bootstrap.py` imports
   two as well. Both preview release workflows invoke paths directly.
   `scripts/aws-host-retained-storage-host-preflight-sea-source.js` contains
   an explicit source inventory. Check `.rwx/push.yaml` independently.
6. **Rust.** Both `experiments/rust-runtime/apps` and
   `sdk/rust/examples/steady-file` have a `steady-file` binary; the example's
   is feature-gated. The bridge and example both have a `steady-file-rs`
   binary. Avoid accidental reuse by building specific packages in separate
   target directories. Check the binary chosen by `paired.py`, typed fixture,
   `identity.test.mjs`, paths in `sdk/rust/tests/*.mjs`, `--locked` builds,
   `--include-ignored` and Node-blocked consumers.
7. **CI scope.** At this SHA the `build` aggregate depends on only `test-ci`,
   `jest`, `coverage`, `package-sea`, `soak-controller`, and `preview-dry-run`.
   Check the additional `node-free`, `rust-runtime`, `replacement-recovery`,
   `remote-recovery`, `magnetic-first-run`, and preview consumer/recipient
   chain explicitly. A green aggregate alone is insufficient for this move.

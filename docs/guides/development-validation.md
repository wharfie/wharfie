# Development validation

Wharfie's merge authority starts from a clean checkout with the exact Node pin
in `.nvmrc`/`package.json#devEngines` and npm pin in
`package.json#packageManager`:

1. GitHub Actions starts the non-Jest checks from `test:ci`, two Jest shards,
   the packed-install and real Linux SEA proof (`npm run verify:package:sea`),
   the Python soak-controller tests and the preview dry run
   (`npm run verify:release:preview`) independently. Each Linux runner starts
   with its own `npm ci`. The `coverage` job checks both shards on another
   clean runner. `build` runs with `always()` and requires all these jobs,
   `node-free` on every target, `rust-runtime`, and the
   [paired M1 producer and verifier](../../conformance/v1/qualification/WORKFLOW.md)
   to succeed. A failure, skip or cancellation blocks the aggregate. Re-run
   **all** jobs afterwards: evidence from an earlier attempt is rejected.
2. RWX independently clones the proposed commit, retains the Git index for
   layout lint, runs `npm ci`, and runs lint, the ordinary test suite, and
   all four TypeScript programs.
3. `test:ci` means lint, all four TypeScript programs, coverage thresholds,
   package-content and provider-boundary verification, and a production-only
   dependency audit. It is not shorthand for the host-native or generated-SEA proofs.

`npm run test:full` is the local aggregate, but a developer machine that cannot
build and load the target-native dependencies is not authoritative for the
Linux SEA result.

`npm run lint` also runs `node scripts/check-layout.js` offline. Stage new
files before checking: the checker uses Git for membership and reads the
working tree for content. It checks direct imports and types, generated
entry points, test selectors, guide links and crash breakpoints. Resolve
relative `require` calls from the file passed to `createRequire`. Keep the
SEA's developer CLI lazy and native LMDB behind the storage factory. Add
an enabled test exercising each runtime-computed loader. Do not filter Jest
discovery separately from the named suite lists.

For the retained-storage host preflight, validate a clean `git archive` of
the selected commit, including tests and historical files. The source
snapshot allows 40 MiB of tar bytes, 38 MiB of file content, 2 MiB per
file and 4,096 entries including directories. The archive must match the
full commit tree in paths, modes and bytes. Extraction verifies the paths
and bytes again and sets private modes: `0700` for directories and `0600`
for files, including executable sources.
The [boundary tests](../../test/scripts/aws-host-retained-storage-host-preflight-sea-source.test.js)
check exactly 38 MiB and one byte over with matching Git trees. The
combined M1 source at `183c00f2` reached 37,934,116 bytes. Allowing 2 MiB
more extracted content leaves the `git-archive-tar-v1` receipt limit and
format unchanged. Tar headers, padding and directories still count toward
40 MiB, so either limit can stop a build first.

## Portable guardrails

Check [Portable contract / guardrails](../../.github/workflows/portable-contract.yml)
separately from Wharfie CI's `build`. Require a successful result for the
exact PR head and current description before accepting portable work.
The job is outside the aggregate; making it a required branch check needs
a separate decision. Push and dispatch runs lack PR evidence.

On PRs, the workflow loads the [router](../../scripts/layout/node-routing.js)
and TypeScript version from the event's base SHA outside the candidate's
module tree. Only when both workflow and router are absent there does the
introduction use the candidate. The router compares the head with its merge
base, including deletions. The workflow definition, Node pin and remaining
checks can themselves change in the PR. Review those diffs, the bootstrap
and the [routing evidence](../agents/node-review.md) independently.

Keep the oracle and its local helpers in `conformance/`. The layout check
also covers `test/scripts/portable-contract.test.js`: JS/TS (including
JSX/TSX) may use Node built-ins, reviewed Jest/Ajv imports and in-tree
conformance modules. For Python, Go, Rust, Blood and C, it flags imports, includes
and paths to Wharfie implementations, including tracked Python namespace
submodules, inline and continued imports, Go import and require blocks,
and literal Rust `path` attributes in every `cfg_attr` alternative. Rust
comments and quoted examples are data, including brackets inside them.
Review aliases, search paths,
generated code, dynamic loads, linked libraries and subprocesses yourself.
Exercise engines through public commands and the wire. Never derive
expected answers from a host, SDK, serializer or engine. Keep downloaded
tools and binary outputs outside the checkout, even without an extension.

## Inspect hosted Jest coverage

Ordinary PRs and master pushes run `--shard=1/2` and `--shard=2/2` with
fail-fast disabled. Each uses the isolated wrapper with two workers and
writes its reports under runner temp, outside the wrapper's disposable root.
Local and release `npm run test:ci` still run one full coverage pass.
Only superseded runs of this workflow for the same PR are cancelled.

`coverage` rediscovers the complete test list and both partitions, checks the
actual suite results and assertion counts, and requires every `src/**/*.js` and `quarantine/**/*.js`
file in **each** raw map, including untouched files. After normalizing paths,
it merges Istanbul hits and checks the global thresholds in `package.json`
(70% branches, 80% functions, 75% lines and statements). Missing, extra,
duplicate or mismatched inputs fail the gate. **Re-run all jobs** if a shard
or the merge needs another attempt: a partial retry cannot reuse an earlier
attempt's reports. Record intermittent failures with the run ID, attempt,
suite and diagnostic for #193 before retrying.

To verify parity, include `[jest-parity]` in the PR description when opening
the PR or before pushing the next head. Alternatively, dispatch **Wharfie CI**
on the chosen ref. This adds `jest (full)` on the same `github.sha` (the test
merge commit on PRs). `coverage` must match the full run's test names and
statuses, including skips, and all four per-file totals and covered counts.
Inspect the `Same-SHA parity` log line and `jest-summary.json` below. A
divergence blocks rollout; restore the unsharded gate if parity fails.

```sh
gh run view "$RUN_ID" --attempt "$ATTEMPT" --json jobs
gh run download "$RUN_ID" -n "wharfie-coverage-$RUN_ID-$ATTEMPT" -D "$OUT"
jq '{run, shards, merged: .merged.global, reference: .reference.global, failures}' "$OUT/jest-summary.json"
```

The run retains `wharfie-jest-<run>-<attempt>-<1|2|full>` with `manifest.json`
and `coverage-final.json` for seven days. On a test failure inspect the shard
log and `jest-failure-…` wrapper diagnostic. For #305, measure ten comparable
first-attempt PRs without the extra reference: report creation-to-completion
median and nearest-rank p90 (ninth sorted value), queue delay, elapsed time
including RWX, failures/reruns and summed GitHub job minutes against the
issue baseline. The parity check alone does not establish the timing targets.

### Sharded timing for #305

Collected 2026-12-29 from ordinary 22-job PR runs after #334. The first ten
are the earliest ten distinct PRs whose attempt 1 completed, including one
failure. Superseded cancellations, later runs of the same PR and runs with
the extra full reference are excluded. The baseline contains only first-attempt
successes, so the last column replaces failed #335 with the next PR, #377.

| Median / p90, min:s | #305 baseline | First ten | Ten successes |
| --- | ---: | ---: | ---: |
| Creation → Actions result | 35:59 / 43:12 | 16:44.5 / 17:56 | 16:44.5 / 17:56 |
| Creation → both results | 35:59 / 43:12 | 16:44.5 / 17:56 | 16:44.5 / 17:56 |
| Creation → first job start | 0:03 / 0:04 | 0:03.5 / 0:06 | 0:03.5 / 0:06 |
| Sum of Actions job durations | 93:41 / 104:01 | 100:58 / 104:08 | 101:36.5 / 107:44 |
| Actions failures | 0 (selected) | 1 | 0 (selected) |
| RWX failures | 2 | 0 | 0 |
| Reruns | unknown | 1 | 0 |

RWX finished after Actions in 0 of 11 runs.

p90 is the ninth sorted value. Against the baseline, the first ten's median
time to both results fell 53% and p90 fell 58%. Summed job time did **not**
fall: its median rose 8% and p90 was level. That sum is runner time across
overlapping jobs, not billing. These are different PRs before and after, and
the later runs also include #334, so this is not a controlled test of sharding
alone. RWX's own elapsed time was not kept.

In #335, `node-free (ubuntu-26.04)` failed and one rerun succeeded; the table
uses attempt 1. One failure in ten runs is too few to compare reliability.

[The rows](ci-jest-shards.csv) are PR and Actions run:
#335 52354424377, #368 52398521913, #369 52398967682, #370 52399785052,
#371 52400792677, #372 52401063090, #374 52402105993, #375 52402738745,
#376 52402929542, #378 52404034057 and, for sensitivity, #377 52404110689.
They came from `collect(('current', run, 1))` in `scripts/ci-overlap.py`.
PR numbers were checked against each run's head branch and SHA, because
GitHub may now attribute the heads of #374, #376, #377 and #378 to
aggregate #382. The baseline is
[#305's comment](https://github.com/wharfie/wharfie/issues/305#issuecomment-8155180254).
Do not combine either set with the 19-job sample in [the #361 comparison](ci-overlap.md).
Recompute the table offline and check this section with:

```sh
python3 -B scripts/ci-jest-shards.py
```

Coverage parity is separate evidence: #320's
[run 52330382664, job 161860891088](https://github.com/wharfie/wharfie/actions/runs/52330382664/job/161860891088)
matched the unsharded reference on all 446 suites and 423 source files, with
11,374 tests passed and 14 skipped. It predates #334's worker recycling.

## Packaged and service checks

Run `npm run verify:mcp` for the packaged stdio check alone. It builds the
greetings example for the host, connects the MCP client with no Node on
`PATH`, and checks that two concurrent starts produce distinct runs that
remain available after disconnect. This check also runs
at the end of `verify:package:sea`.

RWX sets `WHARFIE_SERVICE_TEST_TMPDIR=/dev/shm` only for the service-manager
suite's disposable fixtures. Its ordinary workspace can expose different
filesystem device IDs within a service tree, which the production purge guard
correctly refuses. The fixture override keeps these lifecycle tests on one
filesystem; the purge guard and its cross-device refusal assertion remain
enabled. Other tests keep the runner's normal temporary directory.

## Production dependency audit

npm applies overrides from the installing project's root manifest, so a passing
checkout audit does not establish a passing consumer audit. On November 4, 2026,
the checkout passed while a fresh tarball consumer reported 19 moderate
dependency findings through glob and minimatch. These were dependency findings,
not 19 distinct advisories.

The core package no longer depends on Arborist or pacote, which introduced those
paths. Frozen dependency planning reads the authenticated lock directly, and
tarball fetching uses bounded HTTPS with SHA-512 verification. The pinned
Node/npm toolchain and the frozen dependency contract remain unchanged. No
consumer override or release lifecycle hook is required.

`npm run audit:prod` checks the checkout lock. Ordinary CI and the preview tag
workflow also audit the core tarball in their candidate jobs, before handing
off either package. To reproduce that check with the pinned toolchain and
public registry access, run from the checkout root (no `npm ci` required):

```sh
(
  set -e
  candidate="$(mktemp -d)"
  trap 'rm -rf "$candidate"' EXIT
  npm pack --ignore-scripts --json --pack-destination "$candidate" > "$candidate/core-pack.json"
  node ./scripts/audit-preview-candidate.js --pack-report "$candidate/core-pack.json"
)
```

The check verifies the tarball against `npm pack`'s SHA-512 integrity, installs
only core with scripts disabled in a new consumer with isolated npm settings
and cache, and checks the generated lock against the same version and integrity.
It runs `npm audit --omit=dev --audit-level=moderate`, whose report must cover
every locked package. Install or audit failures, invalid reports, and moderate
or worse findings block the handoff. The build compares the release tarballs
byte-for-byte with the candidate before recipient setup or attestation. The
starter demo tests functionality separately.

Preview publication, finalization and recovery repeat the fresh audit before
any GitHub or npm mutation. The publisher verifies and retains a private
read-only copy of the core tarball against the release manifest and uses that
copy for the audit, GitHub asset and npm publication. An earlier pass cannot
substitute for this recheck. Retain any consumer failure instead of lowering
the threshold or forcing dependency downgrades. Rerun the frozen dependency,
native packaging and provider-boundary checks when changing this graph.

On December 5, 2026, the v0.0.18 publication stopped at this gate: the core
range `tar@^7.5.20` had high-severity advisories fixed only in tar 8. The
move to tar 8 replaced the stream calls in extraction, listing, and archive
creation with its promise and web-stream API. A fresh consumer may resolve a
newer compatible version than the checkout lockfile.

## Development dependency overrides

The root manifest's `overrides` cover development-only paths whose published
ranges did not admit a patched version when they were added on December 5, 2026:

| Override | Reason |
| --- | --- |
| `file-entry-cache` → `flat-cache@^4.0.1` | ESLint 8's cache otherwise pulls `rimraf` 3 and `glob` 7. `flat-cache` 4 keeps the same API without them. |
| `@jest/reporters`, `jest-config`, `jest-runtime`, `test-exclude` → `glob@^14.0.6` | GHSA-c6wh-w8c3-cv3g affects every `glob` before 14.0.6. These callers use only `glob()` and `glob.sync()`. |
| `test-exclude` → `minimatch@^11.0.8` | GHSA-c859-jr93-m5j4 affects `minimatch` 7.4.0 through 11.0.7. `test-exclude` calls only `minimatch()`. |

They apply only in this checkout and never to a package consumer. Remove each
override once its parent's own range admits a patched version, and keep
`npm audit` at zero findings.

## Failure reports

The Jest runner and real SEA verifier automatically retain a small JSON report
when their setup, execution, or cleanup fails. They print its path under the
checkout's ignored `.wharfie/validation-failures/` directory and still clean
their owned temporary workspaces. Success creates no report. A report contains
the runner, execution phase, safe command identifier, elapsed milliseconds,
and known child exit status or signal. Arguments, environment variables,
stdout/stderr, error messages, and stacks are not retained; the normal console
output remains the detailed diagnostic source.

On macOS and Linux, a package command with a deadline of at least 12 seconds
is sampled six seconds before that deadline. Only a timeout keeps the sample
under `validation-failures/samples/` (up to ten files). The JSON report names
it when available, including for coordinator inspection and takeover. Samples
contain process state and may include stack frames. They omit command arguments
and unrelated verifier children. On macOS the report keeps numeric thread IDs,
frame counts, addresses and selected wait functions, omitting raw process,
thread and queue names that can contain arguments. A finished sample adds no
wait. The verifier waits up to one second for a missing sample or up to five
seconds total for a recording in progress, then keeps any partial evidence
and stops the sampler.

Reports are at most 2 KiB, with at most ten retained per runner. Publication
prunes only recognized report files, leaves unrelated files and links alone,
and uses a per-runner guard to serialize retention. An overlapping publication
or unavailable report directory warns and skips reporting without replacing
the original failure or preventing temporary cleanup. A killed child is
reported before Jest forwards its signal. Killing the supervising runner
itself can prevent reporting; if it is killed during publication, the empty
`.jest-report.lock` or `.package-sea-report.lock` directory can remain. After
confirming no corresponding validation process is running, remove only that
empty guard to allow future reports. Do not use recursive cleanup for a guard.

To test concurrent pruning, start with ten valid reports and check that at
least one child replaces an older report. Contention can leave fewer than
ten successful writes, even when every child exits cleanly.

## LMDB on macOS

On macOS, LMDB coordinates processes that share a store through System V
semaphores. A sandbox that denies System V IPC, as some agent shells do, makes
every store open fail with `Operation not permitted: Attempting to setup locks`.
Run local suites outside such a sandbox. Before lmdb 3.5.8, any failed open
also crashed the process instead of throwing: SIGABRT with an invalid free in
`node.napi.node` on macOS, SIGSEGV on Linux. That is the native abort earlier
local runs reported. Rarely, an open on macOS that races another process's
close of the same store fails with `Invalid argument: Attempting to setup
locks`. One Linux arm64 probe of the same open/close pattern did not show that
error; Linux keeps robust mutexes inside the lock file instead. Linux is still
affected when one process opens and closes a store while others write to it:
[lmdb-js #370](https://github.com/kriszyp/lmdb-js/issues/370), which is still
open, reports lost writes, `MDB_PROBLEM` errors, and SIGSEGV on Linux x64.

Wharfie therefore keeps every resident store (the control store and the
application-state store) open in at most one process at a time:

- A process opens a store natively only while it holds that store's holder
  lock: `lmdb/wharfie-holder.lock`, a SQLite file lock beside `lock.mdb` that
  the kernel releases when the process exits. A read-only open holds it
  shared, a writable open holds it exclusively, from before the open until
  after the close.
- A long-lived writer (the resident, `ops worker`, a foreground `wharfie run`
  or `activity run`) binds a store host socket, then takes the lock, then
  opens. Another would-be holder is refused before it opens anything, except
  the service manager's resident, which waits up to 30 s.
- While a holder runs, operator reads go through its host, and the commands
  that must change a held store (service activation, coordinator takeover)
  write through it. Other writable opens are refused.
- A conflicting open waits up to 10 s, then fails with `LocalStoreBusyError`,
  which names the holder from `lmdb/wharfie-holder.json`. Readers leave no
  record; `lsof lmdb/wharfie-holder.lock` lists them.
- A store is opened only by the user who owns it; run commands as that user.
  Any other user, root included, is refused before anything in the store is
  touched. Before creating missing store or CLI directories, Wharfie checks
  the nearest existing parent. It must be yours or a root-owned directory
  that is sticky (like `/tmp`) or not writable by group or others. A directory
  you cannot search is refused even if root owns it. Check permissions or use
  a path you own. Never delete or replace the lock file while any Wharfie
  process uses the store: a second file is a second, independent lock.

Test and verifier code follows the same rule: read through the product path,
take the holder lock when opening an installed store directly, and read
without it only beside the process the test holds stopped. The one exception
is the application-state store, which has no read host: the package
verifier's live READY proof and some crash-matrix reads still open it beside
a running resident, and `verify:package:sea` prints how often
(`applicationStateBesideHolder`). A test that keeps a read-only environment
open blocks a resident from starting.
`test/storage/lmdb-open-choke-point.test.js` fails when a new open site appears in
`src/` or `scripts/`.

## Disposable Linux service proof

`npm run verify:remote-recovery:systemd:lima -- --snapshot` runs the focused
[packaged remote recovery proof](remote-recovery.md#reproduce-the-recovery-proof).
It uses real SSH, systemd and packaged executables with a synthetic provider
journal, and verifies recovery after SIGKILL plus safe replay against the healthy
replacement. Native x64 GitHub CI runs the same proof; the Mac driver uses an
owned Lima VM with Rosetta for the x64 payload on Apple Silicon.

`npm run verify:service:systemd:lima` is a separate destructive gate for one
newly owned Ubuntu VM with Lima 2.1 or newer and the pinned Node 24.13.1
host runtime. Use macOS with VZ or a disposable Linux x86_64 runner with
QEMU, OVMF and read/write access to `/dev/kvm`. The Linux driver supports
only this lifecycle scenario. It selects the same digest-pinned x64 image,
guest provisioning and probes as the x64 Mac. After a forced stop it
waits up to 30 seconds for the original QEMU process to exit before
reopening the disk. The driver builds the installed npm package's SEAs, kills the
resident, force-cycles the VM, and requires explicit inspected coordinator
takeover-and-release before fresh destination adoption and READY. Automatic
restart must fail closed while the crashed coordinator remains ACTIVE.
Two additional packaged-resident kills bracket destination-authority
advancement from a retained ADOPTED predecessor. Before the destination
advance, control and destination still carry the last confirmed ADOPTED floor;
after the destination advance but before its control CAS, the destination has
the new barrier while control still carries that exact floor. The handoff never
replaces confirmed ADOPTED control evidence with PREPARING. These cases use the
exact selected service executable and normal service entrypoint with the
systemd unit stopped. They are process-boundary proofs, not systemd MainPID
kills or additional host reboots.

At an inspector stop the verifier reads the control store through a live
host if one is available. A paused host cannot answer that handshake.
Only a read-only observation of the exact holder paused by this inspector
may proceed beside it. Each observation closes before the next resume or
service switch. After SIGKILL, compare the reopened state and public
coordinator, history and output receipts before attempting a restart.
`test/scripts/systemd-proof-store.test.js` exercises the holder changes.
On failure, check `host.log` for the last activation write verified after
SIGKILL. If the guest lacks a readable user journal, `service-journal.log`
captures up to 200 entries from that boot for the guest UID and proof unit.

The boot observer gives all read-only operations one shared 120-second
monotonic deadline under its 150-second systemd start bound. Each command gets
only the remaining budget and runs in a fresh POSIX process group; timeout
hard-kills the group and reaps the direct child, with a bounded synchronous
wrapper as the final backstop. Wall-clock time is used only for receipt
timestamps.

Both guest verifiers use the fixed canonical
`/var/tmp/wharfie-systemd-proof` direct leaf and reject
`WHARFIE_SYSTEMD_PROOF_ROOT`, symlinked path components, unmarked existing
directories, wrong ownership, or wrong modes. Recursive reset is allowed only
after validating the current UID's exact 0700 root and exclusive 0600 JSON
ownership marker.

Default source mode refuses a dirty checkout, tracked local-credential paths,
and local Git export overrides. For an unfinished worktree, explicitly use:

```sh
npm run verify:service:systemd:lima -- --snapshot
```

Both clean-commit and snapshot capture materialize their exact regular-file
allowlist in a new private Git repository, require its tree paths, modes, and
hashes to match the manifest, and archive only that synthetic tree within a
fixed size bound. Snapshot mode also includes selected nonignored new files;
it never commits, stages, or resets the original checkout. Pathname exclusions
remove local credentials such as `.npmrc`, ignored untracked files, and
generated/tool state from both manifest and archive, but are not a general
secret-content scanner. Review the selected source before running a proof.
The retained `source.tar` and `source-provenance.json` identify exact copied
bytes, exclusions, original HEAD/index/status, and the separate capture
commit. The helper executing host cleanup is itself bound to those captured
bytes. A snapshot result is not evidence for the original HEAD alone.

The driver creates an isolated Lima namespace, uses no host-folder mounts or
forwarded SSH agent, preserves the real HOME, and downloads the pinned image
into an owned private cache. Its absolute Node, host-helper, curl, and Lima
executions use purpose-specific clean environments: host JavaScript cannot
inherit `NODE_OPTIONS` or `NODE_PATH`, and image download cannot inherit proxy
or TLS credential variables.

The driver reserves commit-labelled staging before downloading or creating a
VM; existing or concurrent results are never overwritten. Publication first
validates that canonical `SHA256SUMS` covers the exact sorted regular-file set,
then exclusively creates the visible destination, copies every data file with
no-replace semantics, and rehashes the copies. It exposes `SHA256SUMS` last and
revalidates the complete published seal. By default, success removes the VM
and private image/state directory. A failed VM deletion retains its files for
diagnosis; `WHARFIE_SYSTEMD_PROOF_KEEP_VM=1` also deliberately retains the VM
and private root. Inspect `cleanup.json` before claiming complete cleanup.
Failures after receipt reservation normally receive separate checksummed
failure directories, not successful proof receipts. Pre-reservation refusals
produce no receipt; failed finalization retains staging and reports its path
instead.

## Deliberate boundaries

These are the complete repository-level validation exclusions and their exit
conditions. Inline ESLint suppressions inherit the scoped rationale below or
must state one adjacent to the directive; they leave with the parser or fixture
seam that requires them.

| Boundary | Exact scope and authority | Exit condition |
| --- | --- | --- |
| Generated lint/format roots | ESLint ignores `dist/`, `tmp/`, and `coverage/`; Prettier also ignores `build/` and `.llm_context_verify/`. They are generated output and may not contain tracked source. Prettier leaves the generated `package-lock.json` to npm. | Remove or narrow an ignore before tracked source is placed there. |
| Scratch lint root | ESLint ignores `scratch/` for unsupported experiments. Maintained application fixtures have moved to `test/fixtures/apps/`, where they are linted and included in the test TypeScript program. Tests must not depend on scratch files. | Move a maintained test input into `test/fixtures/`, or a supported user example into `examples/`, before relying on it. |
| Test lint rules | Files under `test/**` are still linted. Their override disables Jest assertion-count/conditional-test rules, dynamic-require rules, process-exit rules, and documentation requirements that conflict with fixtures and subprocess tests. | Remove each override when enabling that rule over all of `test/**` is clean and preserves the test's intended failure/readability boundary. |
| SEA verifier typing | The program rooted at the exact files in `tsconfig.sea-verifier.json` uses `noImplicitAny: false` and `strictNullChecks: false`. Those roots and their verifier-only imports are procedural host/proof harnesses, not shipped runtime modules; library declaration checking remains enabled. | Remove each override when that exact program passes with its inherited value. New runtime code must live in a strict source program rather than expanding this exception. |
| Native fixture declaration | Only the test TypeScript program maps the `lmdb` module to `test/types/lmdb-esm.d.ts`. The declaration checks the fixture's `open`, `get`, `put`, and `close` usage with unknown read values and explicit missing-value guards. LMDB 3.5.11's upstream declaration uses a CommonJS export assignment in an ESM package, which fails NodeNext checking. Runtime imports and the fixture's exact dependency lock are unchanged; `skipLibCheck` stays false. | Remove the test-only mapping when the pinned dependency supplies a valid NodeNext declaration, then check the fixture against that declaration. |
| Extensionless CLI launcher | TypeScript cannot admit the extensionless npm bin file `bin/wharfie`. ESLint, CLI tests, and packed-install verification cover its import-and-error-forwarding wrapper. | Move any additional launcher logic into checked `src/` code. If the wrapper becomes more than delegation, rename it to JavaScript and update the package `bin` mapping so it enters typecheck and coverage. |
| Native external test | `test/packaging/kitchen-sink-native-externals.test.js` is opt-in during the ordinary Jest run and is authoritative through `npm run test:native`. | Fold it into the ordinary suite when every supported hosted runner can rebuild, load, close, and reopen the target-native dependency without host-specific process failure. |
| Platform-conditioned tests | The conditional cases in `test/run-jest.test.js`, `test/cli/cmds/ops-resident-worker-command.test.js`, `test/recovery/ops-workflow-sigkill.test.js`, `test/recovery/application-state-readiness-crash-subprocess.test.js`, `test/host/core-runtime-dependencies.test.js`, `test/quarantine/aws-controller/deployment-aws-host-activation-persistence.test.js`, `test/storage/local-service-session.test.js`, `test/recovery/managed-effect-crash-subprocess.test.js`, `test/recovery/managed-effect-settlement-crash.test.js`, `test/recovery/managed-effect-successor-crash-subprocess.test.js`, `test/service/systemd/observation.test.js`, and `test/service/systemd/systemd-user-service-manager.test.js` run only on the POSIX or Linux hosts whose kernel behavior they assert. GitHub's Linux gate is authoritative for Linux cases. | Remove a condition when the behavior becomes platform-independent; add that platform to hosted CI before claiming its conditioned behavior. |
| Coverage boundary | Jest collects coverage from `src/**/*.js` and `quarantine/**/*.js`. Declarations, tests, examples, the extensionless `bin/wharfie` wrapper, and repository-only verification scripts do not count toward runtime coverage thresholds; their behavior is covered by their direct gates. | Expand the pattern or move code under `src/` before any additional JavaScript becomes part of the shipped runtime. |
| Separate SEA proof | `verify:package:sea` is outside `test:ci` because it installs a packed tarball, constructs native executables, and runs long crash matrices. Its result counts toward the aggregate `build` check. | It may be folded into `test:ci` only if the separate timeout, failure visibility, clean packed install, and real Linux execution remain intact. |

The repository-wide lint exceptions are `jsdoc/check-types`, `camelcase`, and
`no-template-curly-in-string`. The `test/**` override additionally names
`jest/max-expects`, `jest/no-conditional-in-test`,
`jest/no-conditional-expect`, `jest/no-standalone-expect`,
`import/namespace`, `import/no-dynamic-require`,
`jsdoc/no-undefined-types`, `jsdoc/require-jsdoc`,
`jsdoc/require-param`, `jsdoc/require-param-description`,
`jsdoc/require-returns`, `jsdoc/require-returns-description`,
`jsdoc/tag-lines`, and `n/no-process-exit`. Each exception exits independently
when running ESLint with that rule enabled over its exact scope is clean and
does not weaken an intentional fixture or subprocess boundary.

Fourteen line-level `@ts-ignore` directives remain in nine files:

- `test/storage/db-adapters-contract.test.js` contains a table-driven
  assertion seam;
- `src/execution/activities/worker.js` contains the text-loader import and
  worker-option seams;
- `src/storage/adapters/dynamodb.js`,
  `src/packaging/bundle/resources/base-resource.js`, and
  `src/packaging/bundle/resources/reconcilable.js` contain legacy collection/object typing
  seams; and
- `src/packaging/bundle/build-resource.js`,
  `src/packaging/builds/build-resource-group.js`,
  `src/packaging/builds/actor-system.js`, and
  `src/packaging/builds/lib/macos-signing-credentials.js` contain injected
  build globals or symbol-indexed private channels.

Their exit condition is a narrow declaration, guard, or typed test double that
makes the immediately following operation pass without suppression.

Six existing test files still use whole-file `@ts-nocheck`. They run in Jest
and are linted, but TypeScript does not check their bodies. The topology
capability suite no longer needs that exception: its request/response doubles
are typed. These remaining exclusions are explicit test-harness debt:

| File | Unchecked seam | Exit condition |
| --- | --- | --- |
| `test/helpers/db-adapters.js` | Recursive document maps, key schemas, and the in-memory transaction-expression emulator. | Type recursive stored values and expression evaluation, including empty/missing items. |
| `test/recovery/reconstructed-resident-work-crossing.test.js` | Partial payload, supervisor, application-state, and resident-process doubles. | Give the scenario builders explicit state and narrow contracts for the ports each scenario exercises. |
| `test/service/resident-coordinator-authority.test.js` | Deferred promises, timing controls, and a mutable authority protocol harness. | Type the deferred values, event states, and protocol transitions. |
| `test/service/resident-execution-reconstruction.test.js` | Heterogeneous history builders and intentionally partial ledger/distribution doubles. | Type history variants and the exact reconstruction ports supplied by each double. |
| `test/scripts/publish-preview-release.test.js` | Malformed package fixtures and a mutable npm/GitHub command emulator. | Separate invalid external input from validated records and type the emulator's state/results. |
| `test/scripts/run-dynamodb-coordinator-authority-live-proof.test.js` | Provider/protocol state machines and injected SDK/filesystem doubles. | Type the modeled states and the explicit provider/filesystem ports. |

New whole-file suppressions are not allowed. Any new line suppression requires
an adjacent rationale and should be removed in the same change that types its
seam. `@ts-expect-error` negative API tests are assertions, not exclusions.
Update this inventory when an exception is added or removed; a passing
TypeScript program does not prove that a suppressed test body was checked.

## TypeScript program coverage

The four checked programs have distinct jobs:

- `tsconfig.json` checks shipped source and declarations, quarantined modules,
  supported examples and ordinary repository scripts, including the macOS
  upgrade preflight entry point.
- `tsconfig.app-implementation.json` explicitly checks `src/app.js` and
  `src/single-node-deployment.js`. Their same-name declarations can otherwise
  shadow the implementations.
- `tsconfig.test.json` checks the Jest and type-contract suites.
- `tsconfig.sea-verifier.json` checks the bounded native/host proof harnesses
  under the temporary strictness boundary above.

Tracked runtime, test, or verifier JavaScript outside `scratch/` must belong
to one of those programs. The extensionless `bin/wharfie` wrapper documented
above and the standalone `scripts/soak-controller/gate.mjs` entry point in
the installed soak harness are outside these four programs. A same-name
declaration is not evidence that its JavaScript implementation was checked.

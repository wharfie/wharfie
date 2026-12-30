# Cutover checks and commands

Acceptance criteria for the [one-PR plan](agent-reorg.md). These are future
checks, not results. **F** is frozen master, **M** is the repaired move,
**P** is the parallelization point and **H** is the final candidate. Compare
the same platforms and toolchains. Record head and CI merge SHA separately;
verify the CI merge tree is the candidate tree on F.

## Baseline and manifest

- Pin Node 24.13.1, npm 11.12.0 and Rust 1.100.1 at this reference, and
  recheck pins at F. Record OS, architecture, UID class, test switches,
  lock hashes, package manifests, `git ls-tree -r F`, dependency graphs,
  command transcripts, durable fixtures and platform-specific case inventory.
  Use separate checkout, home, temporary, data and Cargo target roots.
- Dispatch Wharfie CI on F with the full Jest reference. Save bounded
  receipts, normalized inventories, versions, outcomes, run links and tree
  IDs outside the hashed/packed tree before CI artifacts expire. Keep test
  payloads private. Capture both npm tarballs from a clean tree before root
  install, then run `npm ci`. Repeat the relevant gate commands below on F.
- Expand the [move sheet](agent-reorg-map.md) into
  `docs/plans/agent-reorg-map.json` in the implementation PR. One record per
  tracked input: `old, blob, mode, destinations[], disposition, writer,
  pack, typePrograms[], suites[], faultIds[]`. Record new files separately,
  including splits, symbol/case correspondence and explicit merges. For a
  merge, mark **each** input `merge` with the same single destination,
  including the input whose path survives. Compare
  against the Git index and a new checkout. Cross-check: 407 source renames
  including quarantine, one doc retirement and 365 test-tree renames
  (358 suites) at the planning snapshot.
- Resolve relative references against **old** locations first. Rewrite only
  known file references and verified module-relative directories. Never
  globally replace `'../'`: `native-inputs.js` and `inputs/bundle.js` use it
  in traversal checks. Update mocks, URL constructors, declaration imports,
  worker locators, fixtures and generated text. Retain a reproducible transform
  and its hash in PR evidence; remove single-use machinery from the final
  product. Keep the historical map fixed after cutover.

## Offline layout check

Add `node scripts/check-layout.js` to `npm run lint` and document it in
`docs/guides/development-validation.md`. Derive ordinary checks from tracked
files and local rules; no network, builds or global per-file registration.
During cutover also run `--base <F> --map docs/plans/agent-reorg-map.json`
in an integration checkout with F available. Fail with file, line, target,
rule and owning domain.

1. Use the installed parser and TypeScript resolver on JS, MJS, CJS,
   declarations, JSDoc, re-exports, `require`/resolve, URLs and dynamic
   imports. Enforce case and the dependency table. Distinguish emitted
   program inputs from loaded code. Resolve computed local constants; for
   user entry, package and provider loaders require a local boundary test.
   Compare actual generated imports and esbuild input lists in the build.
2. Reject stale paths in current docs, examples, scripts, selectors,
   workflows, `.rwx`, shell/Python/Rust callers and fixture strings, including
   split path segments. Permit exact dated citations, the historical map and
   deliberate negative assertions. Check relative links and original heading
   IDs, including duplicate heading slugs, and the published guide redirects.
3. Require the implementation and test inventories, package roots, explicit
   test lists and breakpoint definitions below. No product dependency on
   quarantine or ignored output. At M compare mapped edge sets to F before
   enforcing the final direction at P. Recheck P and H without exceptions
   for old edges.
4. Test the checker against deliberately bad temporary trees: reverse a
   re-export, import quarantine lazily, remove a generated entry, hide JS
   behind a declaration, lose one of several named suites, add a new LMDB
   open, shift an anchor and break a guide fragment. Each must fail its own
   rule and the clean controls must pass.

## Test and type parity

Run on F, M and H with fresh output paths under `$OUT` outside the repo:

```sh
npm run lint
npm run typecheck
npm test -- --listTests --json --outputFile="$OUT/discovery.json"
npm run test:coverage -- --json --outputFile="$OUT/results.json" --coverageDirectory="$OUT/coverage" --coverageReporters=json
npm run test:replacement-input
npm run test:replacement-process-death
npm run test:native
npm run verify:package
```

- Compare `node_modules/.bin/tsc -p <config> --listFilesOnly` for all four
  programs. Root all product domains and `quarantine/**/*.js` in strict
  `tsconfig.json`; retain checked scripts, companion, examples and ambient
  types. Explicitly root both `src/app.js` and `src/single-node-deployment.js`
  in `tsconfig.app-implementation.json` despite their `.d.ts` siblings.
  Preserve `tsconfig.test.json`'s LMDB mapping. Cover all new proof helpers
  in `tsconfig.sea-verifier.json`; its relaxed options cannot be the sole
  check on runtime code. Keep declaration checks and suppression budgets.
- Compare the multiset of `(mapped suite, full test name, status)` including
  parameterized cases, skips and todos. Record split cases one by one.
  Normalize only known path/stack substitutions in `node-sea-bundle` and
  `activity-log-sink`; never discard whole names. Require every old case
  exactly once and inspect all additions. Repeat discovery **and execution**
  with JSON output for each targeted script. Use mapped `--runTestsByPath`
  lists and independently check actual selections: 19 replacement inputs,
  four process deaths with `--detectOpenHandles`, one native externals suite
  with `WHARFIE_RUN_NATIVE_EXTERNALS=1` on this tree. Zero exit is insufficient.
- **Keep all 425 JS files in the measured population at M.** Add
  `quarantine/**/*.js` beside `src/**/*.js` in package Jest settings,
  `test/ci-jest.js` and `test/scripts/ci-workflow.test.js`. Test an untouched
  quarantined file in the aggregator. Keep global branch/function/line/statement
  thresholds **70/80/75/75**. Compare mapped per-file counters at M; review
  executable-line changes due to rewriting. At H require decision coverage
  through splits, with a separate active-only report so evidence can't mask
  an active regression.
- Include **`[jest-parity]`** in the PR body. Require shards 1/2 and 2/2 to
  be disjoint and exactly equal in union to the unsharded run on the same
  SHA, run and attempt. Check `jest-summary.json`, source sets, raw counter
  structure and merged vs full per-file summaries. Rerun all shards together.
  This comparison cannot detect a suite deleted from both runs; keep the
  F-to-H comparison too.

## Package, identity and quarantine

**Distribution delta:** replace `src/core/**` with one explicit glob per
new product root in `package.json#files`. Update `requiredRuntimeFiles()` in
`scripts/package-verification.js` and the package surface assertions. Keep
public specifiers, declarations, `main`, executable mode, peer pins, examples,
loader behavior and `packages/aws` intact. Ban the old root, abandoned v1
content and repository-only files. Compare actual `npm pack --ignore-scripts
--json` file lists, extracted paths, modes, bytes and hashes against the
translated F manifest plus reviewed edits. Expect 460 − 107 − 2 − 1 = 350
core entries at M on this baseline, **not** a permanent count after splits.

Move the 107 [enumerated AWS files](agent-reorg-evidence.md) only after
rechecking their callers at F. Keep `deployment-{openssh-transport,ssh-host-key,ssh-identity,profile,provider-scope,revision}.js`
active. Removing two more would require changing the `wdi1` helper surface
of the still-used provider-scope module. Keep the 21 shared dependencies
single-sourced. Preserve all 103 dedicated suites, the three directly
importing fixtures, `iam-retries.js` and the mixed namespace cases. Preserve
lint, strict checking and coverage for `quarantine/unreferenced/src/` too;
confirm no consumer of either private helper before moving it. No deletion
of controller evidence before [ADR 0035](../architecture/decisions/0035-two-provider-single-node-self-deployment.md)'s
replacement live proofs. No resurrection of public profile authoring.

**Identity:** use identical authored inputs and lock to compare
`createRuntimeInput`, runtime file descriptors and prepared revision across
checkout, extracted tarball and isolated install at the **same SHA**. Keep
`wharfie-runtime-v1`, the depth-three compiler root and exact documentation
exclusions for surviving files. Moving code changes new revisions. Never
pin them to F, hide source from hashing or migrate retained work. Changing
a runtime file must perturb the digest; editing an agent card must not.

| Locator to repair | Independent proof |
| --- | --- |
| `src/app.js`, `app.d.ts`, `host/version.js`, `bin/wharfie` | Source loaders, `execution/batch/types.js` type resolution and root metadata. Exercise installed consumers of each public specifier; reject private ones. |
| `packaging/builds/actor-system.js` | Parse generated stdin. Resolve `cli/packaged/{packaged-app-entry,index,with-mcp,ledger-service-command}.js` and `host/{packaged-app-storage,local-app-storage-context,core-runtime-dependencies}.js`. Exercise both variants, developer lazy load and internal dispatch. |
| `function-resource.js`, `sea-build.js`, native adapters and package inputs | Resolve the public app alias, private attempt wrapper, `execution/activities/` native sources, `host/package-input-helpers.js`, `.worker.js` text loader **and** direct fallback, LMDB lock asset and source maps. Keep the snapshot LMDB child probe in its own launching module. |
| `packaging/bundle/esbuild.js` | Update segmented `src/host/aws-provider-module.js` suffix **and** both `require.resolve` sites. Derive a test copy's path from the real installed loader independently. Byte-equal copies collapse; unrelated basenames and different bytes do not. Stale test and production literals can agree incorrectly. |
| `scripts/verify-provider-{boundary,free-sea}.js`, `build-preview-release.js` | Update installed roots and self-host import to `packaging/application/installed-wharfie-self-package.js`. Refuse checkout, symlink and substituted consumer lock. Require exact generated markers and sealed provider policy. |
| Harnesses outside the JS graph | Fix the five source entries in `aws-host-retained-storage-host-preflight-sea-source.js`; verify a clean Git archive. Check `scripts/soak-controller/{gate.mjs,check_bootstrap.py,tests/test_never_created.py}`, both preview workflows, `test/systemd/boot-check.js`, installed-store helpers, Lima and remote recovery children. Exercise staged copies outside the repo. |

Run the six bundle graphs in the evidence appendix, actual generated entries,
and clean installs with and without the matching companion. Include missing,
incompatible and broken provider cases. No AWS SDK/Smithy in provider-free
graphs, MCP only in its selected packaged host, no companion pickup from the
environment after sealing. Keep the 170-package and 85 MiB budgets. Use a
clean home and unrelated working directory without parent `node_modules`.

## Fault sites

- Inventory **cases and operations**, not just strings. There are 31 literal
  stops in `scripts/verify-package-sea.js`, eight in the ledger and six in
  the operator. Keep one reviewed table in `scripts/packaging/sea/breakpoints.js`
  with old/new case ID, side of write, suffix, enclosing function, anchor,
  ordinal, total occurrences and intended hit count. Keep actual postconditions
  beside each scenario. Bind installed bytes and inline `sourcesContent`,
  unique suffix, mapped expression, reverse lookup and paused breakpoint ID.
- `const reconciliation = {` occurrence 2 is ordinary effect reconciliation
  (old ledger line 22290). `const next = await readVerifiedRun(` occurrence 3
  is the post-commit read in `appendOrReplay`. The second operator `sourceView`
  follows fresh successor execution. Recompute ordinals, prove the same
  phase, and reject perturbed source, occurrence, suffix and column. Update
  the literal and regex in the relocated `sea-build.test.js`.
- Require real stops, deaths, reopen, replay, before/after receipts,
  dispatch counts, orphan accounting and cleanup. Preserve effect, mixed
  settlement, reconciliation, successor, workflow, timer/signal, schedule
  restart, handoff, readiness and blocked-output cases. Keep both native
  consumers using the public receipt parser: retarget the source assertions
  in `test/scripts/package-sea-verification.test.js` to their actual modules.
  Stage nested helpers for `validation-failure.test.js`, which copies only
  top-level JS today. Exercise exit, timeout, signal and cleanup failure.
- In `verify-systemd-user-service-linux.js` verify post-write activation,
  the failing-resident injection in the installed ledger-service command,
  and both sides of readiness advancement. Keep real hit order and boot
  observer. These probes are not all covered by PR CI.
- In `test/storage/lmdb-open-choke-point.test.js` retarget file names and
  escaped regexes, including the lazy host route. Retain exact open counts,
  `routeWrites`, `hostReads`, holder-lock imports, no ownership changes,
  script scan and `.default(` guard. Include quarantined JS in the scan.
  No automatically refreshed expected counts.

## Compatibility and final proof matrix

On disposable roots compare fixed-clock, fixed-ID transition requests,
records, replay and errors on vanilla, LMDB and DynamoDB contract doubles.
Test each of the four ledger write paths with additional conditions and
stale authority. With F create completed work, a waiting signal, stopped
effect, interrupted activation and synthetic journal. Close owners and have
H inspect/rebuild each, comparing verified state, exact retry behavior and
absence of side effects with F. Reverse roles using new roots and retained
identities. Also test **refusal** to dispatch under a different revision;
real upgrades must follow drain/update/rollback. Compare journal-only status
for same app/older revision and wrong app, with no store creation or writes.

| Required proof at H | What to collect |
| --- | --- |
| `npm run test:ci`, `test:native`, both replacement scripts, `verify:package:sea`, `verify:magnetic-first-run` | All gates above, production audit, provider boundary, actual Linux relocation, native/MCP/input proofs, wrapper diagnostics and first-run output |
| `node scripts/verify-app-init.js`, `node scripts/verify-deployment-journal-capacity.js`, `python3 -B -m unittest discover -s scripts/soak-controller/tests` | Actual fixture execution, child paths, capacity limits and soak bootstrap; account for platform guards, compiler, hosted OpenSSH, ACL and UID-specific cases |
| `npm run verify:checkpoint-worker` on Linux and macOS; `npm run verify:service:systemd:lima` in a disposable VM | Use the existing macOS login/upgrade fixtures and a clean-commit Lima run, not `--snapshot`. Collect activation, reboot, takeover and cleanup. Require all three hosted SSH/systemd jobs: repair, restore and update with synthetic providers |
| Rust and bridge below | Actual package, binary and test inventories per host, including ignored tests |
| `npm run verify:release:preview` plus hosted preview chain | Exact core and companion candidates, fresh consumer audit, self-host with empty PATH, isolated recipient, cleanup and consumers on 24.13.1 and 24.x. Rehearse policy and recovery from exact assets with fixtures |
| Split docs tests, `test/cli/docs-site-*.test.js`, local site preparation, four fresh-agent tasks | Preserved links, exact flags on correct hosts, working snippets, disjoint write sets |

Require the full `.github/workflows/ci.yml` matrix. `build` covers only
`test-ci`, `jest`, `coverage`, `package-sea`, `soak-controller` and
`preview-dry-run`. Separately verify `node-free`, `rust-runtime`, remote
and replacement recovery, `magnetic-first-run` and `preview-{candidate,self-host,recipient,consumer}`.
Check `.rwx/push.yaml` on the same head with its tmpfs and memory settings.
Inventory path-filtered builder jobs and run affected checks explicitly.
Keep master-only Hetzner and live-cloud/soak operations on their existing
policies; a skipped job is never a substitute for a required proof. No
publication, provider mutation, credential change or live proof for retirement
is part of this move.

### Rust details

Compare locked Cargo metadata, resolved features, output paths and
`cargo test -- --list` before/after for both workspaces. Reproduce the
`rust-runtime` workflow with translated paths: fmt, clippy with warnings
denied, SDK docs, SDK all-feature tests excluding `resident-apps`, default
build, MCP example, `tests/*.test.mjs`, release `steady-file-example` and
`tests/packaged.mjs`. Check `resident-apps` separately including clippy,
`cargo build --locked -p resident-apps` and, from `sdk/rust`,
`node --test --test-timeout=60000 apps/identity.test.mjs`. Preserve bridge
lint, typed app, Python tests, `bundled-node`, `named`, `daemon`, ignored
crash variants and `compare.py --cgroup` in the experiment.

With failing `node`, `npm`, `npx` shims first on PATH and a fresh absolute
`CARGO_TARGET_DIR`, run on Linux x64/arm64 and macOS arm64:

```sh
cargo test --locked --manifest-path sdk/rust/Cargo.toml --release -p wharfie-resident
cargo test --locked --manifest-path sdk/rust/Cargo.toml --release -p resident-apps -- --include-ignored
python3 -B sdk/rust/tests/consumer.py --login-fixture "$RUNNER_TEMP/login-words"
```

On F use `experiments/rust-runtime/Cargo.toml` for the second command.
Exercise `sdk/rust/tests/installed-service.sh` with release `typed-workflows`,
`typed-workflows-v2` and the login fixture on Linux x64 and macOS. After
the timer kill, edit the input, resume, remove it and replay. Verify the
original observation and **two attempts** on both hosts. `completedActivities`
counts steps, not starts. In the native fixture query `started`/`retried`
events in sequence order read-only after shutdown, following
`resident/src/ledger/prune.rs:93–96`. Require one start per activity, no
retry and the identical records on replay.

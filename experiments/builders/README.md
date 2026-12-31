# Remote check experiment

For a trusted Linux machine you already own, start with the
[native check candidate](candidate.md). A successful
[candidate workflow](../../.github/workflows/builder-client.yml) produces
both native clients, a matching host kit and the locked `count-words`
starter. These are time-limited CI downloads, separate from the core
Wharfie preview. For the Python controller and linked executable proof,
see [check, cancel and retrieve a linked build over SSH](remote.md).
For the default `--remote` placement, preview [CodeBuild setup](serverless/README.md)
and [one submission](remote.md#serverless-preview) offline. The
[two-worktree measurement harness](latency/README.md#collect-a-trial)
collects cold and seeded trials on a registered SSH host.
The [native client plan](native-client-plan.md) describes the boundary
between this fixture pilot and support for registered applications.
For parallel reviewers, see [pair a client with Marginal](candidate.md#use-with-marginal),
the [registered mi recipe](registered-check.md) and
[agent acceptance tests](marginal.md#local-loopback-trial).
For a short-lived two-slot `mi` worker, see the
[Hetzner operator pilot](hetzner/README.md) and
[Lambda MicroVM feasibility assessment](serverless/microvms.md).

## Acceptance plan

[Wharfie Builders #359](https://github.com/wharfie/wharfie/issues/359) is a
contributor experiment for the locked `count-words` app. A hosted proof
tests the implementation. Record the following evidence before recommending
a placement to developers:

1. **Named host ([#365](https://github.com/wharfie/wharfie/issues/365)).**
   Review the worker image, pin its ID and dependency seed, and register a
   dedicated two-slot Linux x64 host. From a separate Mac with a prebuilt
   recorder, check the broken edit and fix, recover the original attempt
   after disconnecting and cancel a concurrent check. Repeat recovery
   across a host reboot, including retrieval of a retained binary. Match the client
   receipts against the host ledger, stopped processes and removed source.
2. **Executable ([#367](https://github.com/wharfie/wharfie/issues/367)).**
   Authorize two independent release links on that host. Compare the
   downloaded digests and verify the winning binary on a clean Linux
   recipient, including revision identity and replay with admissions paused.
3. **Interactive use ([#364](https://github.com/wharfie/wharfie/issues/364)).**
   Run the [paired trials](latency/README.md) with the same laptop, client,
   worker and two worktrees. Bind observed charges, including interrupted
   runs. Test a private warm lease only if **both** cold and read-only seeded
   modes miss the latency or cost targets. Missing evidence is not a miss.
4. **On demand ([#366](https://github.com/wharfie/wharfie/issues/366)).**
   The [roadmap](../../ROADMAP.md#not-now) requires the two-provider proof
   and an explicit capability decision. After both are recorded and the
   supervisor image is approved, run the [disposable proof](serverless/README.md)
   in an authorized account. Verify role isolation, lost launch recovery,
   cancellation, private cleanup and teardown independently. Collect
   provider-specific timing and billing evidence before comparing placements.

### Hosted observations, 2026-12-30

The [private bridge trial](https://github.com/wharfie/wharfie/actions/runs/52819590521)
recovered one overlapping attempt, cancelled the other, checked the broken
edit and fix, then linked and retrieved the same source twice. The two
attempts took 72.62 and 72.93 seconds including download. Both files were
10,527,720 bytes with SHA-256
`5e5fbf9f635982f1de507ae9b8a04a8dcab9301bd53a9e51336a209fd4ae9c8e`.
The client container and SSH host shared one runner.

In a [separate workflow run](https://github.com/wharfie/wharfie/actions/runs/52818804375),
a second Linux runner verified its SSH handoff against the same digest and
replayed revision `wrv1_qudPYXt1vZYx0AS0qRR-NDcztyUcu3TMKSG_sYuhqK4` with
new admissions paused. These observations establish neither general
reproducibility nor laptop-to-host latency.

The [offline CodeBuild trial](https://github.com/wharfie/wharfie/actions/runs/52820974905)
lost each launch acknowledgement, reopened the controller, and reconciled
a cold compile error, a seeded fix and a queued cancellation. All three
reported stopped with empty inventories. This used the real nested worker
with a fixture queue and bucket; AWS behavior and costs remain unmeasured.

## Local baseline

Start with [the standalone fixture](../../test/fixtures/apps/builder-count-words)
for #360. It consumes both crates from the v0.0.19 Git tag, resolved to
`f1c396428850b2c00190f431dba2e8acb0d7d942` in its own lockfile. It can be
copied out of the repository. Generate a new lock on a trusted development
machine when dependencies change; the check never updates it.
Use Python 3.9+, Rust 1.100.1, a native C
toolchain and an otherwise idle machine. From the repository root:

```sh
target=$(rustc -vV | awk '/^host:/ {print $2}')
cargo fetch --locked --target "$target" --manifest-path test/fixtures/apps/builder-count-words/Cargo.toml
python3 -B experiments/builders/benchmark_test.py
python3 experiments/builders/benchmark.py --target "$target" --pairs 5 > baseline.jsonl
```

Run only on a machine where a short burst of normal local compilation is
acceptable. `--target` asserts the native host. Add `--verify-only` for
the preflight alone: omit the feature, use a nonexistent feature, name
the wrong binary and select a package outside the workspace. Each must
give the expected Cargo error. Then check the clean app with one job.
The script refuses local Cargo configuration and strips inherited flags.

## `count-words/resident-check-v1`

```sh
cargo check --frozen --manifest-path Cargo.toml --package count-words \
  --bin count-words --no-default-features --features resident \
  --profile dev --message-format=json --target x86_64-unknown-linux-gnu
```

For both remote placements require native Linux x64, glibc 2.39, Rust and
Cargo 1.100.1, GCC 13.3.0, no extra compiler flags, and the SHA-256 digest
of the exact worker image in the operator profile. A tag is insufficient.
There is no approved worker image yet; record the verified digest and
toolchain versions before either remote comparison. Use a separate restricted
fetch step and an isolated worker: `--frozen` alone does not sandbox dependency
build scripts. Linux results cannot establish macOS-only behavior or vice versa.
The laptop benchmark substitutes its native triple and C compiler.

Each scenario starts with fresh outputs and cached sources. Changing
`input.words.len()` to `input.words.lun()` in `src/main.rs` must produce
E0599 in the resident binary. The fix must emit a non-fresh artifact for
that binary with the resident feature in the intended target directory. We run
one cold pair then the requested warm pairs. Workers start each edit
together with separate target directories. Compare Cargo defaults with two
jobs per worktree. Measurements use monotonic seconds and wait4 per check
(CPU and OS-reported maximum RSS, not simultaneous process-tree memory).
Percentiles are nearest rank; diagnostic times use only broken warm edits.

## Laptop results, 2026-12-28

[Raw samples](macos-arm64.jsonl) from a Mac14,2 (8 CPUs, 24 GiB, macOS 26.6,
Apple clang 17.0.0), using the commands above with `nice -n 15` on the
benchmark. This was a working laptop with competing tasks, not a controlled
comparison of job limits. In particular, two default cold checks finished
sooner than the single check. Repeat under stable load before choosing a
parallelism setting. The outside-workspace negative control was added and
verified separately after this run.

Each cold cell gives the individual workers' measurements, in worktree
order. Cold means no previous outputs, not an empty dependency cache.

| Worktrees | Jobs each | Diagnostic (s) | Finish (s) | CPU (s) | Max RSS (MiB) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | default | 88.695 | 88.722 | 93.297 | 317.0 |
| 1 | 2 | 95.537 | 95.591 | 89.898 | 323.4 |
| 2 | default | 56.069, 55.493 | 56.091, 55.520 | 81.577, 81.366 | 335.5, 326.9 |
| 2 | 2 | 116.645, 116.768 | 116.675, 116.789 | 77.601, 77.760 | 313.5, 323.5 |

Warm cells give p50 / p90 per edit, pooled across worktrees. Discard the
initial broken edit and its fix. That leaves five diagnostics and ten
completions per worktree; the two columns have different populations.

| Worktrees | Jobs each | Diagnostic (s) | Finish (s) | CPU (s) | Max RSS (MiB) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | default | 0.336 / 0.622 | 0.361 / 0.621 | 0.195 / 0.238 | 75.7 / 120.0 |
| 1 | 2 | 0.228 / 0.271 | 0.222 / 0.283 | 0.179 / 0.208 | 75.7 / 120.0 |
| 2 | default | 0.262 / 0.300 | 0.271 / 0.299 | 0.176 / 0.201 | 75.7 / 120.0 |
| 2 | 2 | 0.255 / 0.322 | 0.222 / 0.287 | 0.164 / 0.204 | 75.7 / 120.0 |

Two default cold checks consumed about 163 CPU-seconds together. The
warm edit is already cheap here. A remote check could reduce cold laptop
load while making the next edit slower; report those effects separately.

## Gate before remote work

Proposed interactive targets on two worktrees: reduce laptop CPU per edit
by at least 80% vs limited local, warm p90 first diagnostic within 5 seconds
and p90 completion within 10 seconds; at most USD 0.05 compute per useful
edit including paid idle time, cancellations and failed launches. Count
both the intended diagnostic and successful fix as useful. Report storage,
network and log costs separately. Only consider a bounded private warm lease
(#364) if both cold and seeded modes miss the latency or compute cost targets.

Under the [project boundaries](../../PROJECT.md#deliberate-boundaries) this
is a contributor experiment for Wharfie applications only. The
[roadmap](../../ROADMAP.md#not-now) still requires the two-provider proof
and an explicit capability decision before adding a new resource type.
Local fixtures and CI inventory can proceed. No approval for live spend,
new infrastructure or changing any merge gate follows from this benchmark.

# Remote check experiment: local baseline

Start with [the standalone fixture](../../test/fixtures/apps/builder-count-words)
for #360. It consumes both crates from the v0.0.19 Git tag, resolved to
`f1c396428850b2c00190f431dba2e8acb0d7d942` in its own lockfile. It can be
copied out of the repository. Use Python 3.9+, Rust 1.100.1, a native C
toolchain and an otherwise idle machine. From the repository root:

```sh
target=$(rustc -vV | awk '/^host:/ {print $2}')
cargo fetch --locked --target "$target" --manifest-path test/fixtures/apps/builder-count-words/Cargo.toml
python3 experiments/builders/benchmark.py --target "$target" --pairs 5 > baseline.jsonl
```

Run only on a machine where a short burst of normal local compilation is
acceptable. `--target` asserts the native host. Recipe v1 uses the exact
`RECIPE` in the script with a native target, no additional Rust flags and
the committed lockfile. Linux placement must pin `x86_64-unknown-linux-gnu`,
glibc 2.39, and the Rust and C toolchain image by digest before dispatch.
The Mac comparison does not establish Linux compatibility.

Each scenario starts with fresh outputs and cached sources. A typo in the
resident binary must produce E0599, the fix must check that binary. We run
one cold pair then the requested warm pairs. Workers start each edit
together with separate target directories. Compare Cargo defaults with two
jobs per worktree. Measurements use monotonic seconds and wait4 per check
(CPU and OS-reported maximum RSS, not simultaneous process-tree memory).
Percentiles are nearest rank; diagnostic times use only broken warm edits.

## Gate before remote work

Proposed interactive targets on two worktrees: reduce laptop CPU per edit
by at least 80% vs limited local, warm p90 first diagnostic within 5 seconds
and p90 completion within 10 seconds; at most USD 0.05 compute per useful
edit including paid idle time, cancellations and failed launches. Count
both the intended diagnostic and successful fix as useful. Report storage,
network and log costs separately. If cold remote workers miss latency, test
a bounded private warm lease (#364) before recommending interactive use.

This is a contributor experiment, not a general build system. The
[roadmap](../../ROADMAP.md#not-now) still requires the two-provider proof
and an explicit capability decision before adding a new resource type.
Local fixtures and CI inventory can proceed. No approval for live spend,
new infrastructure or changing any merge gate follows from this benchmark.

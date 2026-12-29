# Does the edit loop need a warm builder?

`decide.py` applies the [#360 gate](../README.md#gate-before-remote-work) to
recorded cold and read-only seeded trials. It decides whether #364's warm
lease deserves an experiment. It starts no worker and approves no spend.

**Current answer: absent data.** The [SSH proof](../ssh_proof.py) checks cold
and seeded behavior on one runner. Its loopback timings cannot stand in for
a two-worktree laptop trial. An approved image, actual costs and measured
trials are still required before considering a warm lease.

From the repository root with Python 3.9+:

```sh
python3 -B experiments/builders/latency/decide_test.py
python3 -B experiments/builders/latency/parity_test.py # needs Cargo; offline
python3 experiments/builders/latency/decide.py \
  --baseline experiments/builders/macos-arm64.jsonl [TRIAL.jsonl ...]
```

Each placement gets its own decision:

| Decision | Meaning |
| --- | --- |
| `absent-data` | A cold or seeded trial is missing. Collect it. |
| `defer` | Cold or seeded meets the latency and spend targets. Record the data and skip the warm machinery. |
| `need-experiment` | Both miss latency or spend. A bounded private lease is worth testing, subject to separate approval. |

Exit status is 0 when every placement is decided, 3 when data is absent and 2
when evidence is rejected. A rejected file stops the whole comparison and
prints no decision.

## Exact targets

Two worktrees, at least five warm pairs, nearest-rank percentiles as in
`benchmark.py`. A value equal to the limit passes.

- p90 first diagnostic at most 5 s, p90 completion at most 10 s, over edits 2 onward.
- Compute at most USD 0.05 per useful edit. Add idle, cancelled and failed-launch
  charges, then divide by all broken and fixed edits, including the first pair.
- Mean laptop CPU per warm edit at least 80% below the baseline's two-worktree,
  two-job run. With the committed baseline (0.170 s) that leaves 0.034 s.

Storage, network and log charges are reported separately. A laptop CPU miss is
also reported, and keeps that mode out of `meets_all_targets`. It does not lead
to `need-experiment`, because a warm worker cannot make the laptop client
cheaper. `defer` therefore means "no warm lease", not "use remote checks".

## Collect a trial

This needs #363's executor, an approved image and authorization to spend. On
the laptop to be judged:

1. Run `benchmark.py --pairs 5` and keep its output unchanged as the baseline.
2. For each placement, run a cold trial (no build outputs) and a seeded trial
   (the same read-only seed for every check, no writable state kept between
   checks). For a [named host](../remote.md), omit `--seed` for cold and use
   `--seed SHA256` for seeded. The recorded request must bind the same
   digest as the trial header. Make the benchmark's edits in two worktrees,
   starting each edit together.
3. Time from just before the client captures the edit until the laptop has the
   mapped diagnostic and the final result. Use a monotonic clock on the laptop,
   and `wait4` for client CPU and RSS.
4. Take charges from billing records after they settle. Include all idle time
   until the resources stopped. Write 0 only for something checked.
5. Keep failed trials and the raw billing export. Do not drop slow edits.

Write one JSONL file per placement and mode. The first line identifies the trial:

```text
kind             "wharfie.builder.latency-trial", schemaVersion 1
evidence         "measured"; anything else is refused
mode, seed       "cold" and null, or "seeded" and the seed's SHA-256
baseline         SHA-256 of the baseline file
system           the baseline header's system value
rust, gcc, glibc worker's `rustc -vV`, "13.3.0", "2.39"
```

Then one line per check: all `benchmark.py` edit fields (`worktrees`, `jobs`,
`worker`, `phase`, `edit`, `broken`, `diagnostic_s`, `elapsed_s`, `cpu_s`,
`max_rss_bytes`). Use Cargo defaults (`jobs: null`) or two jobs per worktree
(`jobs: 2`), the same for both modes. Also include:

```text
submission       unique submission ID
request          exact text of the client's job-NAME/request file
digest           plan digest returned with the result
exit_code        101 for the broken edit, 0 for the fix
diagnostic       {"code","path","line"} of the mapped error, or null
fresh            Cargo's value for the fix's count-words artifact, which must be
                 false (it was rebuilt); null for the broken edit
transfer_bytes   bytes sent and received
compute_micros   compute charge for this check, millionths of a dollar
```

The last line holds the charges that belong to no single check, in
millionths of a dollar:

```json
{"waste_micros":{"idle":0,"cancelled":0,"failed_launches":0},"other_micros":{"storage":0,"network":0,"logs":0}}
```

[recorded-request](recorded-request) is a real #371 request for the
unmodified fixture, using that README's example profile. It ran nothing, and
the tool refuses its policy and profile as trial evidence.

## What the tool can and cannot catch

It refuses incomplete or repeated edits, a different baseline digest or system
string, mismatched worker versions listed above, mixed profiles or placements,
requests whose hashes do not match the edit, results for another request,
fixes that were not rebuilt, and outcomes that differ from a clean check.
The system string does not identify a physical laptop, and `rustc -vV` does
not verify the Cargo version. Check both against the run records, along with
the raw receipts and billing records. The tool cannot detect a falsified file
that says `measured`.

`parity_test.py` runs real local Cargo. It shows that keeping client
modification times makes a warm target directory pass a same-size error. It
then checks that receiver-set times and an exact file set match clean checks
through that error, reverts, an `include_bytes!` change, deletion and rename,
with a second worktree unaffected. The #371 recipe refuses build scripts.
Overlapping edits, interrupted transfer, generation order, lease expiry,
cancellation and toolchain, dependency or environment invalidation need the
real worker and are **not tested here**. Test them before retaining a warm mode.

# Does the edit loop need a warm builder?

For the installed **protocol 2** client, real Cargo, or the private Marginal
driver, use [registered native trials](native.md). The recorder trials below
are for the older `count-words` path; their Mac baseline, plans and billing
format cannot qualify the registered recipe.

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
python3 -B experiments/builders/latency/measure_test.py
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

This needs a registered [named host](../remote.md) with two free slots, an
approved image and authorization to use it. `measure.py` has no default host
or local fallback, and never runs Cargo. The [gated CodeBuild
adapter](../serverless/README.md) is not a measurement backend for this
harness. On the laptop to be judged:

1. Use the unchanged `benchmark.py --pairs 5` output for this laptop as the baseline.
2. Use a prebuilt [native recorder](../client/README.md) and leave the laptop
   otherwise idle. Use the Python that wrote the baseline; the system
   strings must match.
3. Run both modes with the same client binary, Python version, `--pairs`,
   `--wait` and `--poll`. `decide.py` rejects differences in these settings.
   Use a private directory for one comparison and keep every raw file in it:

```sh
m=experiments/builders/latency/measure.py
mkdir -m 700 trials
python3 -B "$m" run --host forge --mode cold --client "$builder" \
  --baseline baseline.jsonl --output trials/cold-1.raw.jsonl
python3 -B "$m" run --host forge --mode seeded --client "$builder" \
  --baseline baseline.jsonl --output trials/seeded-1.raw.jsonl
```

`cold` sends no seed, so the worker starts without build outputs. `seeded`
uses the read-only seed registered in `host-forge.ssh.json` for every check.
Neither keeps writable state between checks. Both modes make the benchmark's
edits in two disposable fixture copies and release each edit together, for
one initial pair and `--pairs` warm pairs.
Each check is one process that records, submits once and polls:

- Elapsed time starts before the recorder and ends with the settled reply.
  Diagnostic time ends with the first reply that has the expected E0599,
  path and line. Any other diagnostic fails the check. Both times include
  the poll delay and a new SSH connection per poll.
- Each exchange records the mapped diagnostic fields, attempt and cumulative
  bytes. Binding checks those observations against the final result, planned
  edits, process exits and host capabilities. Recollect older captures
  without per-exchange diagnostics; the summary alone cannot establish
  when a diagnostic first appeared.
- `wait4` covers the process, recorder and `ssh`, including Python startup
  (also recorded as `startup_cpu_s`). Peak RSS is the largest single
  process, not their sum.
- Bytes are the protocol data exchanged with the host. They exclude SSH
  framing, handshakes and TCP. Take network charges from billing.
- The winning `check` receipt binds the exit code, Cargo freshness and
  dependency reuse to the request and attempt. Upgrade the host before
  measuring. The hosted proof runs the seeded sequence over loopback; its
  `hosted-loopback` records cannot be bound to laptop billing.

The recorder digest is checked between edits, outside the timing window.
The collector rejects literal loopback destinations, but cannot prove a
DNS name points to a separate machine. Verify the actual host independently.

A check stops polling after `--wait` seconds (default 960). A stalled last
exchange can add two minutes before the process group is killed. The run
stops after the first failed edit, `INT`, `TERM` or `HUP`. It fences each
unsettled submission under its own ID and prints any it could not confirm.
Repeat `remote.py cancel ID` for those. A lost reply also fails the run;
there are no retries under a new ID. The raw file names each submission
before it can start and keeps all events, partial checks and cancellations.
Without a final `complete` record a run is incomplete. If the harness itself
was killed, cancel the planned submissions that have no settled reply. Exit
status is 0 for a complete run, 1 for an incomplete one and 2 for a refusal.

## Add observed charges

Wait for billing to settle, including idle time until the resources stopped.
Write the charges in millionths of a dollar. List **every** planned submission
from this run and from incomplete runs of the same mode in its directory.
Write 0 only for something checked, and do not estimate. If a host has no
usable compute charge, the answer stays absent data.

```json
{
  "kind": "wharfie.builder.latency-billing", "schemaVersion": 1, "evidence": "observed",
  "raw": "SHA256_OF_THE_COMPLETE_RAW_FILE", "source": "billing export name and period",
  "compute_micros": {"latency-RUN-worktree-0-0": "OBSERVED_INTEGER"},
  "waste_micros": {"idle": "OBSERVED_INTEGER", "cancelled": "OBSERVED_INTEGER", "failed_launches": "OBSERVED_INTEGER"},
  "other_micros": {"storage": "OBSERVED_INTEGER", "network": "OBSERVED_INTEGER", "logs": "OBSERVED_INTEGER"}
}
```

Save the output of `rustc -vV` from the exact worker image too; the host only
reports the version and target. Then:

```sh
python3 -B "$m" bind trials/cold-1.raw.jsonl --baseline baseline.jsonl \
  --billing cold-billing.json --rustc worker-rustc.txt --output cold.jsonl
```

`bind` adds checks from incomplete runs to `cancelled` when the host confirmed
the cancellation and to `failed_launches` otherwise. Do not include them in
`waste_micros` yourself. It refuses a second complete run of the same mode in
the directory, so a slow run cannot be quietly replaced. It writes nothing
that `decide.py` would refuse. Keep the raw files and billing export.

## Trial format

`bind` writes one JSONL file per placement and mode. The first line identifies the trial:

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

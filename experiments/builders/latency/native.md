# Registered native trials

Measure a pair of live `mi` edits from request to feedback. A **useful edit**
is either the intended, current mapped compiler error or a verified fix.
An unresolved, stale, revoked or unverified check cannot stand in for one.
The [reporter](native.py) runs offline on an analysis machine. The author
path is the installed client and system OpenSSH, plus the existing Git and
Marginal tools. Timing does not grant permission to send.

## Hosted fixtures

Use the [native candidate workflow](../../../.github/workflows/builder-client.yml).
Both client targets are tested before the installed Linux trial. Public CI
uses only the [synthetic layout](../fixtures/marginal). The default run
compares a synchronized bad edit and fix on two worktrees with immediate
versus bounded inspection. Dispatch with `paired: true` for five additional
bad/fix pairs per tree on each seeded service and a complete cold run.
The separate [fault test](../registered_proof.py) can pause containers and
break SSH. Its jobs and clocks never enter a performance sample.

The control uses the installed exchange with a zero quiet wait. Both
arms use the same new native client, image, read-only seed and edit hashes.
This isolates waiting on the host; it is not a replay of a previous laptop
run. Compare inspection count, authentication through greeting, poll delay,
bytes, CPU and feedback percentiles together. The control and bounded
comparison uses only warm edits when available. Timings are observations,
not CI speed assertions. All hosted measurements are `hosted-loopback`,
including an isolated client on a bridge.

### Private Actions entry point

In a disposable **private Linux Actions job**, verify the candidate as in
[candidate.md](../candidate.md#get-the-matching-files) and use the matching
checkout. Supply a trusted fixture executable installed by Marginal CI:

```sh
python3 -B experiments/builders/candidate_proof.py "$DIST" \
  --dispatcher-driver "$DRIVER" --pairs 5
```

Each invocation gets an empty paired HOME with a single imported profile,
two disposable synthetic source trees, and a live, pinned two-slot kit. Its
argument order is:

```text
DRIVER CLIENT PAIRED_HOME HOST TREE_0 TREE_1 WARM_PAIRS OUTPUT
```

The driver owns its isolated Git repos, dispatcher, fixture plugin, synthetic
provider and launch limits. Use a fresh grant per service; finish and reconcile
all sends before exit. The harness checks the paired HOME's `ssh list`
for outstanding IDs, including unmeasured grant checks.

The driver gets a scratch HOME, PATH and the timing switch.
It must propagate the switch to both plan and check, keep private
state outside the trees, and write one private JSON array of edit rows to
`OUTPUT`. Exit 0 only on complete success. Keep helpers in the driver's
process group and join them before returning. On exit or timeout the Linux
harness stops remaining group members before reaping the driver. It takes
no dispatcher credentials or source locations, discards driver stdout/stderr, and reads
only the bounded result and sidecars. All processes in the fixture share a
trusted CI account; this is not reviewer confinement. Use the separate
[reviewer fixture](../marginal.md#local-loopback-trial) for FIFO, helper,
sealed-card and patch behavior.

## Workload and clocks

1. Independently qualify **two immutable registrations** on the same worker
   and locked project. Save the exact `host/prepare.py` JSON from each
   qualification. Cold has no seed; seeded pins the qualified read-only
   seed. Use the same image qualified in both modes. Use distinct placements,
   profiles, ledgers, service roots and restricted keys. Never omit the seed
   from a seeded request or reuse a service name with altered policy.
2. Use the same client bytes and worktree edits in each mode. In each tree
   introduce the intended `words.lun()` E0599, then fix it. Vary a harmless
   comment per tree and pair so each edit has a distinct source digest
   within the trial. Start both trees together for each edit; join both
   before advancing. Edits 0 and 1 are initial. Edits 2–11 are the
   minimum warm cohort. Warm means repeated **requests**, not persistent
   writable workspaces. Each check gets new writable state.
3. Enable [private timing](../registered-check.md#optional-private-timing-v1)
   separately on the client and worker. Measure from the helper request
   **before** FIFO, selection and staging until first verified current
   diagnostic delivered to that reviewer, and until verified final feedback.
   Include client startup, SSH, validation, receipt checks and stale checks.
   A helper's five-second return is not delivery. Join the same live request.
   Use one monotonic origin across both trees and integer microseconds.
4. Retain evidence for every launch, including interrupted runs, privately.
   Record intent before send. On ambiguity follow
   [original-ID recovery](../marginal.md#when-a-reviewer-disappears).
   Do not substitute an inspection, retry, or a later fast run for missing
   feedback. Keep incomplete runs out of the useful denominator and include
   their charges. Never copy raw messages, manifests, filenames, Git trees,
   the whole paired HOME, SSH logs, credentials or compiler output into a
   measurement.

## Evidence v1

Use JSON objects with `schemaVersion: 1`. Hashes are lowercase SHA-256.
For an independent run the private owner supplies a
`kind: "wharfie.builder.native-trial"` header and `edits` array:

| Header | Source |
| --- | --- |
| `environment`, `driver`, `mode`, `slots` | `independent-host` or `hosted-loopback`; `marginal` or `native`; `cold` or `seeded`; 2. |
| `machine`, `worker`, `client` | Stable opaque hashes identifying the laptop and worker across modes, and the installed binary SHA-256. Verify the physical separation independently; a DNS name cannot prove it. |
| `placement`, `registrationDigest`, `project`, `image`, `seed` | From the pinned `host describe` and matching probe. Cold `seed` is null. `qualification` is the matching operator JSON (`image`, `project`, and only for seeded, `seed`). |
| `complete` | True only when the planned sequence finished, including reconciliation. |

An edit row contains:

| Fields | Meaning |
| --- | --- |
| `tree`, `edit`, `startUs`, `queueUs`, `diagnosticUs`, `completionUs` | Zero-based tree and edit; shared monotonic start; FIFO wait; time to feedback (null on fixes); time to final delivery. Durations relative to start. |
| `cpuUs`, `maxRssBytes` | Attributed user + system CPU including launcher, Git, native plan/check and reaped SSH descendants; highest single-process RSS in bytes. Count a child once. Do not difference a process-wide child counter across concurrent edits. |
| `planDigest`, `registrationDigest`, `requestDigest`, `sourceDigest` | Exact approval (`plan.digest`), immutable registration, ordered request and manifest hashes from the same plan. |
| `submission`, `attempt`, `exitCode`, `state`, `outcome`, `releases`, `certified`, `check` | From the validated final event, matching actual process exit, `recorded`, sent intent, known attempt and terminal worker row. Include the entire check receipt. `stale` must be false after the dispatcher rechecks inputs. |

For a private join, copy **only** the timing files after process exit and
worker publication, preserving the relative `job-…` directories under a
private state copy. A directory join requires one distinct approval per
edit; a repeated preview can replace an observation. The worker copy
contains the two files per attempt.
`bind` adds `plan`, `native`, `admit` and `execute`. `receiptDigest` in
the native trace hashes compact sorted-key JSON of the verified `check`.
The joined trial hash uses the same encoding (UTF-8, no trailing LF).
These are correlation checks, not an alternative to pinned live verification.
Direct reports recheck the same allowed timing fields, labels and worker
clock IDs. One ordered request cannot identify two different manifests.
An offline preview must report explicit zeros for SSH traffic, inspections
and child CPU. Missing counters leave qualification pending.

```sh
n=experiments/builders/latency/native.py
python3 -B "$n" bind cold.json --state "$COLD_TIMING" --worker "$COLD_WORKER" \
  --output "$PRIVATE/cold.bound"
python3 -B "$n" bind seeded.json --state "$SEEDED_TIMING" --worker "$SEEDED_WORKER" \
  --output "$PRIVATE/seeded.bound"
python3 -B "$n" report "$PRIVATE/cold.bound" "$PRIVATE/seeded.bound"
```

## Read the report

`wharfie.builder.native-report` separates initial and warm nearest-rank
p50/p90. Diagnostics use only broken edits. Require both plan captures,
the check's explicit `--plan` read (`approvalUs`), initial capture and
recapture inside staging, and native resource counters including child CPU.
Native `captureStageUs` is the union of capture and staging. For the single
mapped error it includes a third capture, after reconciling the inspection
that returned the error and before emitting the diagnostic. This read is
required in addition to the dispatcher's own staleness check. `submitUs` and `inspectUs`
contain SSH startup, authentication through greeting, packet, transfer,
acknowledgement or reply, exit and validation. The reply can overlap most
of the worker's execution. Each complete exchange must include its own
ordered phases and subsequent reconciliation. Measure the worker's available
time from the start of request transfer through receipt of the corresponding
reply: acknowledgement for admission, first diagnostic-bearing reply for
feedback and final inspection reply for cleanup. SSH exit and validation
cannot account for work already reported in the reply. `outsideNativeUs`
includes the queue and time outside the two instrumented invocations.
Protocol bytes exclude SSH framing.

Worker points use a single Linux boot. Both cleanups must precede the
next edit's first admission. `warmCargoOverlaps` counts warm
edit indices where both workers' Cargo intervals overlap on that clock.
The overlap cannot exceed the time both requests were active after FIFO.
At least one such observation per mode is required for qualification;
overlapping reviewer waits alone can hide entirely serial execution.
The separate installed fault proof checks live compiler processes.
`serviceUs` spans admission through
settlement. `workerQueueUs` is the nonnegative gap from the admission return
to dispatch; dispatch can observe the commit just before that return.
`cleanupUs` spans Cargo finish through physical removal, source disposal
and settlement. `outsideServiceUs` subtracts the service duration from
end-to-end time. `orchestrationUs` subtracts **only Cargo**. These are
overlapping views. Never sum them, subtract absolute clocks from different
machines, or treat waiting for SSH as pure network time.

For an independently observed reference and charges, add `--baseline FILE`,
`--cold-bill FILE` and `--seeded-bill FILE` to `report`:

- `wharfie.builder.limited-local`: `evidence: "observed"`, same `machine`,
  `project`, `recipe: "marginal-intelligence/mi-check-v2"`, `jobs: 2`,
  `worktrees: 2`, and `edits` with matching `tree`, `edit`, `sourceDigest`
  and descendant-inclusive `cpuUs`. Record `startUs` and `completionUs`
  on a shared local clock, with overlapping pairs in the same order.
  For each broken edit, `diagnosticDigest` is the SHA-256 of compact
  UTF-8 JSON `[code,path,line]` for the intended mapped error; null on
  fixes. It must match the native trace. Use the comparable limited-local
  workload on the same laptop, not the starter baseline or a runner.
- `wharfie.builder.native-billing`: `evidence: "observed"`, `currency: "USD"`,
  `trial` (bound trial hash), `invoiceDigest` of the final observed charges,
  `computeMicros` keyed by every useful submission and `wasteMicros` keyed
  by `idle`, `retention`, `cancelled`, `failed`. Allocate all compute once,
  including failed attempts and idle time through deletion. The sum must
  equal `totalComputeMicros` in millionths of a dollar. Report separately
  observed `storage`, `network` and `logs` in `otherMicros`; omit the object
  when unknown. A rate, quota reservation or estimate is not a bill.
  The report retains the bound allocation for independent hosts even for
  native-only or interrupted trials. If the first launch failed before
  any useful edit, use `complete: false`, `edits: []`, `computeMicros: {}`
  and allocate the full bill to waste. Cost per useful edit and its target
  require measured previews, explicit approvals and staging for every edit,
  plus matching diagnostic identities and delivery times for all broken
  edits, including the initial pair. The CPU target requires attributed
  native resource observations for every warm edit.

Targets: warm p90 diagnostic ≤5 s, completion ≤10 s, warm CPU reduction
≥80%, and total observed compute ≤$0.05 per useful edit including the
initial pair. The 2 s orchestration stretch is separate. Missing evidence
is pending (exit 3), including a lost dispatcher start or completion clock
or a missing local CPU sample. Never substitute the native elapsed time
for a missing end-to-end measurement. Malformed or conflicting evidence is rejected.
Hosted fixtures and native-only timings cannot qualify the dispatcher.

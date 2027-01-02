# Validate M1 driver reports

Use [receipts.py](receipts.py) in the trusted coordinator after preparing
the [batch](README.md#use-in-the-trusted-gate). Each call takes the entire
stdout of one successful driver process. A `compare.Rejected` exception
invalidates the report. Discard all results for the attempt on any error.

```python
import receipts

groups = receipts.engine(raw, info, batch, engine, build_kind, subjects,
                         pins=measurements, contender_payload=opposite_image)
selected = receipts.controls(judge_raw, judge_info, batch, peer_subjects,
                             pins=measurements)
```

Both functions also accept `pins=measurements` as a keyword argument.
**Supply it for independent verification of every setup descriptor and
the substituted handler.** The two calls have separate expected headers
and subject collections. Construct those inputs before reading stdout.
With `measured = subjects.measure(...)`, pass `measured.engine[engine, build_kind]`
and `measured.peers` respectively, and `pins=measured.pins` to both calls.
For `opposite_image`, use the opposite engine's independently measured
`payloads["engine"]` at the same build kind and ordinary 2000 ms stage.
The batch pins its digest. The paired gate also supplies this record to
check the byte count in `one-winner`.

## Inputs

- `raw` and `judge_raw` are `bytes`: UTF-8 JSON objects, one per LF,
  including a final LF. The limits are 8 MiB per report, 512 records and
  256 KiB per record including its LF. Reject blank lines, CR, BOM, invalid
  UTF-8, duplicate keys at any depth, floats, exponents, nonfinite numbers,
  negative zero and integers outside ±(2⁵³ − 1). Only process exit codes
  and signed timing offsets can be negative. The caller must bound capture
  and check process status separately.
- `info` is the independently expected **whole** first object: `commit`,
  `caseBundleCommit`, `caseBundleSha256`, `driverSha256`, `caseBundleFiles`,
  `target`, `profile`, `command`, `delayMs`, `promotion`, `platform`, `python`,
  `go` and `witnessSha256`. `target` is `linux-glibc-x64`; `platform` is
  the producer's glibc version string. `witnessSha256` measures the ordinary
  handler executable. Use `command="engine"` and the batch's promotion flag
  for a build. Use `command="controls"` and `promotion=False` for the judge
  in both modes. The completion record must repeat the five inventory
  fields and command, and report the exact number of passing cells.
- `batch` is the unmodified result of `batch.bind(...)` for this workflow
  attempt. Keep the reviewed suite and trusted inputs immutable for the
  entire comparison. `engine` is `rust` or `blood`; `build_kind` is `test`
  (driver `instrumented`) or `release`.
- Engine `subjects` is a dictionary keyed by **every inventory filename**
  in `batch.subjects`, including the wire and timeout variants. Each value
  is the expected `run.identify` object for this engine and build, even
  when the driver emits only a trial for that stage. The ordinary identify
  line opens the 2000 ms group. Promotion adds another identify line before
  the 60000 ms trials.
- `peer_subjects` is a list of all 22 expected identify objects in driver
  order: `role-peer`, `separate-peer`, `accept-all`, `reject-all`,
  `attempt-id-only`, `combined-peer`, then the other 16 fault subjects.
  The three verifier faults are the separate peer with one payload replaced.
  Only `subject` and the `verifier` measurement differ, so they share its
  descriptor. Preserve repeated labels, in particular both
  `reset-dispatch` legs and both `same-wrong-answer` writers. The
  `disposition-drift` subject uses `protocol-failed`. Use the original role
  peer for the final recovery exercises; there is no extra identify line.

An identify object contains exactly `subject`, `payloads`, `descriptorSha256`,
`sourceLocks`, `seed` (integer 1) and `buildMode`. `sourceLocks` is the
staged descriptor's `inputs`. `payloads` contains `engine`, `handler` and
`reader`, plus `probe` and `verifier` on instrumented builds. Each payload
measurement has exactly `bytes` (positive size) and `sha256` (lowercase hex).

### Additional measurements

Pass the following trusted measurements to both calls for the strongest
checks. The values use the same `{bytes, sha256}` shape as a payload.

```python
measurements = {
    "witness": witness_source,          # exact driver/witness.go bytes
    "variants": compiled_handlers,      # all 26 variant names, including ordinary
    "changedHandler": extended_handler, # ordinary executable followed by one NUL
}
```

The adapter checks the handler digests against the bound candidates and
derives the source locks and descriptors for all variants. Both authored
delays use the same ordinary handler.

With identify records alone, every engine primary and announced peer is
still checked against the trusted record. The two substitution probes must
agree on a distinct handler one byte longer than the ordinary executable;
their descriptor bytes, digests, retained pins and exits must match the
respective recipes. Only `changedHandler` can independently establish the
digest of that extra byte appended to the binary. For the 24 unannounced
setup variants without size and source measurements, the adapter checks
the bound handler digest, peer image, variant, delay, format and uniqueness
of the descriptor and revision. It cannot recompute those two identifiers
without the measurements. These exercises never contribute engine results.

## Outputs and responsibilities

`engine` returns `{inventory_filename: [result_v1, ...]}` for one build.
It requires each scheduled trial exactly once, checks the primary stage,
probe evidence, action and observation order, transaction groups, launch
counts and timing, then builds [flat results](README.md#version-1) from
trusted inventory and candidate fields. The counts are 183 test and 129
release per engine for PRs, or 188 and 131 for promotion.

`controls` checks all setup exercises, both real takeover legs for each
writer, the verifier, admission winners, retimed dispatch controls, caught
assertions, interrupted replays and variant summaries. Every catch must
have `isolated: true`: the driver restored the named fault, and the rest of
the rejected observation then passed. It calls `batch.check_controls` and
returns the 43 selected rows in stream order: 22 passes, 19 catches and two
retimed exercises.

The adapter uses the standard library, local qualification modules and
reviewed case files. It launches no processes and writes no files. A
consistent report alone cannot establish producer identity or prove that
observations occurred. The coordinator verifies the checkout, toolchains,
job and artifact provenance, run and attempt, process success and complete
suite digest. It combines the four builds per filename, writes result JSONL
and calls `batch.check(control_scope, selected, partitions)` once for the
whole attempt. Expect 624 engine results for PRs or 638 for promotion.

## Real capture observations

The [driver](../driver/CUTS.md#eligibility-and-fencing) records exactly one
`schedule-bracket` in `order` for each real `before` and `after` timer trial
at either delay, for `settings-01/takeover-missing` and `takeover-relative`,
and for the good wire trials `split`, `regular-file` and `backpressure`.
This applies to both builds and to judge exercises. The observation adds
no token to `actions`, the independently bound `schedule` or the flat result.
Controlled clocks, ordinary settings workers and all other trials have no
such observation.

The record has `action`, elapsed `ms` and exactly these seven fields:

- `captureReapedMs` is the latest plausible Unix millisecond of the
  guard's observed group reap. It must fall between first worker invocation
  and `scheduled` inclusive. The wait mark must repeat that same `scheduled`
  and give `due = scheduled + delayMs`. A wire trial's mark describes its
  transport instead, so there `scheduled` has only the bracket's bounds.
- `privateMs`, `hitMs` and `inspectMs` time the first bytes revealing
  WAITING. The private read is required. `hitMs` is null on release, even
  for the ignored-arm probe, and in wire trials, which arm no cut. Otherwise
  the first cut's clock must fall between worker invocation and `hitMs`.
  `inspectMs` is null only for the paused capture hook (instrumented
  `timer-replay-01/before`).
- `firstWaitingMs` equals the minimum of the non-null sources and must be
  at least `scheduled`. Once the trial has replaced A, every available
  observation must precede the original due time. All times are integers.
- `uncertaintyUs` is an integer from 2001 through `4001 + delayMs / 2`
  inclusive. It cannot move the lower bound earlier.

After first worker dispatch the paused hook records its capture hit and
two head-4 checkpoints around inspect, then the bracket and wait mark.
Acknowledgement, release, the wait hit and cleanup follow. Polling records
the wait hit on instrumented builds, one head-4 checkpoint, the bracket,
cleanup and the wait mark. Wire trials record only the checkpoint, bracket
and wait mark. Each checkpoint has one entry at epoch 2.

The same checks apply to interrupted replays through the last observation
reached. `short-capture` stops just after the bracket and wait mark, before
acknowledgement. `projection-drift` fails on the private read before the
first WAITING checkpoint. `leaked-fence` reaches that checkpoint and fails
on public inspect. Neither emits a bracket. The positive ordering passes
must reproduce their checked setup exercises, including both the capture
and dispatch brackets.

For both real legs the verify dispatch must follow takeover and precede
`dispatch-bracket`. On instrumented legs (including controlled clocks)
it must follow the committed fire hit. In `before`, acquisition takes at
most a quarter delay and launch follows acknowledgement by at least a
quarter delay. Check the independent 10 s dispatch watchdog from eligibility
even in interrupted replays: a timeout cannot count as `reset-dispatch`.
That replay's fire must also come at least a full delay after takeover.

The due time is exact. `uncertaintyUs` covers only the offset between the
two clocks, from 1 through `2001 + delayMs / 2`. A launch may fall before
the due time by at most that much, and an exec never may. The fire and
STARTED times cannot be later than the launch, allowing for the same
uncertainty. These bounds also allow 1 ms because the invocation time is a
whole millisecond.

For `owner-stuck` and `live-watchdog`, reconcile the [guard clocks](../driver/LAUNCH.md#independent-bounds).
Both native stages transmit a grant timestamp; the command peer uses
send entry. Compare each signal, kill, member exit and reporter exit on
both clocks, allowing for independent microsecond truncation. A first
signal of SIGKILL refers to the same attempt and return as escalation.
`elapsedMs` measures leader exit from the later release endpoint.

In `live-watchdog` the judge stops the guard at its last exit syscall for
one private read. `judgeHoldUs` is the length of that stop. It must be
positive there and zero in `owner-stuck`. It extends only the 5 s cleanup
bound, and `reapedByMs` leaves it out. Both members must have exited before
the time it covers.

The other three guard trials record `guard-evidence` once. `withheld` must be
false in `owner-finish`, which confirms the guard's exit, and true in both
`-unconfirmed` trials, which cut that confirmation. In
`live-exit-unconfirmed` the record follows `inspect-blocked`, because a live
owner may not have read its guard's seal any earlier. An expired guard has
no such record.

## Checkpoints and cuts

Each trial has one exact log of marks, cut hits, notes, launches and private
checkpoints. Every record must be present and in the driver's order, so a
missing read fails even when the actions are complete. Only these can vary:

- the number of read pairs while watching for a retry, or while a drain
  starts. There must be at least one pair, and a watch must last 10 s;
- the position of a launch that no cut holds back. It can come on either
  side of the `released` or `mid-header` hit, and of the release build's
  `pre-due-inspect`. In `fire-first` it can also come at any point while
  the old owner resumes and exits;
- the head after a committed fire.

An interrupted replay must match the same log up to the check that failed.

An empty store still requires a head-0 checkpoint on both sides of an
unchanged-state probe. Admission races record creation and both sides of
inspect. The first-use race also records a fourth READY read after the
contender's refusals. Pure codec and identity vectors do not open a store.
A checkpoint counts the STARTED events at its head, including one whose
launch was killed before the handler could record an entry.

Match a hit to its worker epoch. For a committed fire use the checkpoint
immediately after `after-fire` to distinguish fire alone, fire with a claim,
and fire with STARTED. Check the separate unreleased copy's head-3 reads
around the physical mutation even when the completed copy passed.

The three verifier catches follow the separate peer's `after-entry` trial
and precede its proof exercises. Each replay holds only the calls made with
the replaced verifier, at epoch 4 on that trial's clock. Every call needs
both stable head-4 reads, including the call whose verdict fails. Only
earlier successful calls have proof marks. `mixed-admission` instead fails
at the winner check, before any admission checkpoint.

## Synthetic checks

From the checkout root, with Python 3.10+:

```sh
python3 -I -B -S conformance/v1/qualification/test_receipts.py -v
```

The tests use temporary inventories and synthetic reports, including a
four-build comparison and rejection cases. They require no engine, driver
process or Go toolchain.

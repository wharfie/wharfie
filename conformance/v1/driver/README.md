# Independent first-proof judge

`run.py controls` tests the judge against executable peers. `run.py engine`
tests **one** supplied engine build. The [two-engine gate](https://github.com/wharfie/wharfie/issues/500)
owns building, comparing and aggregating both builds of both engines.
The [suite](../README.md), [manifest](../timer-replay-01.json) and
[cut sequences](https://github.com/wharfie/wharfie/blob/dc3567bb75ee44874b5d5167a68fdfac5b0dfff5/conformance/v1/schedules.json)
are inputs. A peer pass is not an
engine result.

## Reproduce on GitHub Actions

[Portable driver](../../../.github/workflows/portable-driver.yml) runs on
pull requests to master and pushes to master. Select the exact head, not
the merge commit. Its `witness` job checks the checkout and Linux glibc
x64, records Python and Go versions and measures the handler. It needs
Git, Python 3.11+, Go with its standard library, `/proc`, and permission to
trace its own children. No external Python modules or application SDK.
From the repository root on the `ubuntu-26.04` runner:

```sh
test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"
export CGO_ENABLED=0 GOTOOLCHAIN=local
go build -trimpath -buildvcs=false -o "$RUNNER_TEMP/handler" conformance/v1/driver/witness.go
python3 -B conformance/v1/driver/test_witness.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/test_driver.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/run.py controls --handler "$RUNNER_TEMP/handler"
```

While stacked on the earlier #515 tree, the workflow checks out the
updated inputs separately, asserts the exact second SHA and sets
`DRIVER_DRAFT_SUITE` to its absolute `conformance/v1` directory. After
integration the command reads the candidate's own suite. Both modes require
the pinned suite digest in `contract.py`. A split checkout cannot establish
single-candidate qualification.

## Replay a result

Download `portable-driver-<head SHA>` from the run. The artifact contains
one JSONL stream. Use those exact checkouts, toolchains, build flags and
command. Trial names select deterministic orders (seed 1). Run the
whole command, including the fresh-root setup that precedes a fault.

* Header: `commit`, `caseBundleCommit`, target, profile, toolchains,
  `witnessSha256`, `driverSha256` and `caseBundleSha256`. The last one
  covers the reviewed case files only. The gate independently binds the
  complete oracle including driver, witness and peers as `suiteSha256`.
  The driver digest uses the
  [suite framing](../README.md#qualification-unit) over all tracked
  `driver/` files with paths relative to this directory. Subject records
  bind executable and source locks and the exact staged descriptor. Faulty
  wire executables are independently built with a single link-time constant
  and measured separately. Give both engines the same ordinary witness
  and the same corresponding variants.
* `result:"pass"` is one matrix key. `schedule` begins with `trial:<name>`.
  `actions` records the order actually exercised; `order` adds elapsed
  milliseconds, heads, counts, epoch brackets, cuts and timer observations.
  `transactions` are observed ordinals in event order. Compare times
  **within** a trial. New runs have different roots, wall times, sessions
  and fences. Never use one engine's answers to judge another.
* `exercise` is supporting evidence, including setup for faulty peers.
  `caught` is an observed first failure, keyed by assertion, with `matrix`
  distinguishing versioned controls from extra transport regressions.
  Both wrong-answer peers together fill one cell, as do both restart-delay
  trials. `projection-drift` requires all three changes separately:
  generation, protocol-failure disposition and original admission session.
  Require exactly **19** `pass` keys for controls, exit 0 and the
  matching final `complete` record. A missing cut, timeout, malformed
  transport, different first failure, duplicate or unexpected cell fails.
* For each engine and seed the required inventory is **176 instrumented**
  and **124 release** cells; with promotion 181 and 126. A missing
  dependency leaves missing cells and a failing exit. `failed` includes
  an assertion and source locations without operands. Reproduce against
  that revision. Never publish private paths, journals, copied stores,
  snapshots, operator streams, start bytes, verifier frames or authority
  material.

## What is independent

`contract.py` decodes fixed vectors, derives identities and hashes fixture
bytes. Each retained-link trial also checks the actual stored ID before
and after the offline mutation and requires both reader and confirmed
output refusal on that copy. `oracle.py` folds the unsorted committed prefix and compares its
exact shape and every stored projection, including work, holds, starts and
settlement. `processes.py` observes launches, process groups and exits,
and observes the locked native writer's fd 1 writes on wire probes. At
syscall exit it compares the accepted part of each test output buffer
directly against the independent recipe. It leaves the engine's endpoint
to the engine. The native program syncs its initializer and entry journals
before reading P. Its wire journal is separate from the engine transcript.
The controlled clock cannot advance the monotonic watchdog.

`schedules.py` brackets both real takeover orders, the completed empty
poll at D−1 and the first eligible pass at D or D+1. Verification uses
the original bounded engine transcript from `before` after a validated
release and cleanup acknowledgement. The real `after` reuses only P.
The held `after-entry` target must still be blocked after restart and a
full no-retry interval. The same verifier must accept the first target
and specifically reject the lost and same-ID/different-fence targets.
The journal is a comparison, never the source of that submission.

`recovery.py` covers stale writers, delayed reporters, partial delivery,
interrupted drain and live/dead owner watchdogs. `boundaries.py`, `wire.py`,
`probes.py` and `roots.py` drive admission, launch, corruption and ownership
probes. `peer.py` is a synthetic command executable with its own
serialization and transitions; it imports none of the judge.
See [ENGINE.md](ENGINE.md) for staging, test-only seams and gate inputs.
A process kill tests recovery from process death, not a power cut.

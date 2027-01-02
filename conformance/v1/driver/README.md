# Independent first-proof judge

`run.py controls` tests the judge against executable peers. `run.py engine`
tests **one** supplied engine build. The [two-engine gate](https://github.com/wharfie/wharfie/issues/500)
owns building, comparing and aggregating both builds of both engines.
The [suite](../README.md), [manifest](../timer-replay-01.json) and
[cut sequences](../schedules.json) are inputs. A peer pass is not an
engine result.

## What it defends against

Both engines are reviewed source in this repository. The judge must refuse
a wrong engine and every named mutant: ordinary mistakes, missing
confirmations and steps in the wrong order. When it cannot observe a fact
that a check needs, that check fails. It does not claim to stop an engine
written to deceive it, for example through unusual system calls. Source
review covers that. The [known limits](LAUNCH.md#known-limits) list what it
cannot see and what it refuses although the contract would allow it.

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
python3 -B conformance/v1/driver/test_continuity.py
python3 -B conformance/v1/driver/test_preflight.py
python3 -B conformance/v1/driver/test_driver.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/test_cuts.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/test_schedules.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/test_publication.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/test_probes.py "$RUNNER_TEMP/handler"
python3 -B conformance/v1/driver/run.py controls --handler "$RUNNER_TEMP/handler"
```

Use a single clean checkout. `contract.py` verifies the candidate's 32
case-bundle files against the reviewed SHA-256
`fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`.
The [schedule controls](CUTS.md) check guard exit, capture retention,
timer observations and both first-use lock orders before the peer run.
Allow 40 minutes for the entire hosted job including the serial process
tests, four one-minute watchdog exercises and artifact upload. Each trial
retains its own deadline.

## Replay a result

Download `portable-driver-<head SHA>` from the run. The artifact contains
one JSONL stream. Use that exact checkout, toolchains, build flags and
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
  For descriptor and codec probes include each pin or substitution,
  inspect and unchanged check. Include each private canonical call only
  when exercised. Consent refusals record both resolver conditions.
  For missing and changed STARTED evidence the same cell includes the
  completed copy and a second fresh run stopped before release; its
  `unreleased` observations have their own time origin. The gate checks
  these schedules against preselected inputs, never against a peer run.
  `transactions` are observed ordinals in event order. Compare times
  **within** a trial. New runs have different roots, wall times, sessions
  and fences. Never use one engine's answers to judge another.
* `exercise` is supporting evidence, including setup for faulty peers.
  `caught` is an observed first failure, keyed by assertion, with `matrix`
  distinguishing versioned controls from extra transport regressions.
  Both wrong-answer peers together fill one cell, as do both restart-delay
  trials. `projection-drift` requires all three changes separately:
  generation, protocol-failure disposition and original admission session.
  The admission controls hold both peers after mapping, release each
  winner first in turn, then test public P against a private Q decision.
  Require exactly **22** `pass` keys (9 valid, 13 mutant), exit 0 and the
  matching final `complete` record. A missing cut, timeout, malformed
  transport, different first failure, duplicate or unexpected cell fails.
* For each engine and seed the required inventory is **183 instrumented**
  and **129 release** cells; with promotion 188 and 131. A missing
  dependency leaves missing cells and a failing exit. `failed` includes
  an assertion and source locations without operands. Reproduce against
  that revision. Never publish private paths, journals, copied stores,
  snapshots, operator streams, start bytes, verifier frames or authority
  material.

For #500, run controls once per suite, seed and attempt. Partition engine
results by `stagedVariant`, `witnessSha256` (the compiled handler) and
`delayMs`. The common `ordinary` witness,
`mapper-timeout` and each of 24 named wire variants have separate byte locks.
Require 26 partitions, or 27 with the separate 60000 ms plan.
The driver checks each cell's primary variant and delay, rejects a
handler shared by distinct variants and requires one lock per variant.
Each partition must bind its own `witnessSha256`, revision and measured
builds and compare both engines. Independently check disjoint membership
and the complete union against the pinned matrix. The JSONL evidence is
input to the gate; [qualification receipts](../qualification/README.md)
have their own closed schema.

## What is independent

`contract.py` decodes fixed vectors, derives identities and hashes fixture
bytes. Each retained-link trial also checks the actual stored ID before
and after the offline mutation and requires both reader and confirmed
output refusal on that copy. `oracle.py` folds the unsorted committed prefix and compares its
exact shape and every stored projection, including work, holds, starts and
settlement. `continuity.py` checks each admitted read against the last,
including both sides of stable public commands and transitions during
progress. `processes.py` observes [permission to launch](LAUNCH.md)
on the prepared guard's channel. The worker must already have flushed its
acquisition line and committed STARTED. Check that decision at permission,
then again with the guard stopped at creation and the handler stopped
at exec. The worker stays runnable during the reads. Any file change it
starts before exec fails the proof, as does one still in flight from it or
the guard at permission. The guard may write private evidence, but no
observed write, rename or truncation of the store. Match the guard PID through
delivery, and check the group is gone at guard exit, before reparenting.
An orphan reaped by the judge cannot satisfy this check.

The observer compares ordinary activity writes with the synced journal
and observes the locked native writer's fd 1 writes on wire probes. At
syscall exit it compares the accepted part of each test output buffer
directly against the independent recipe. Both `effect-request` and
`effect-request-failed` require one accepted write of the entire pair.
After activity exec the effect probes audit outbound calls and write
destinations, including previously opened fds and aliases. Local socket
traffic requires an observed socketpair and the opposite endpoint in the
other supervisor process. Pin the guard's private transcript through
unlink and compare it with actual wire bytes. A separate exit receipt
must contain exactly the permitted facts. Check worker writes against
the declared layout; verify the contents of atomic replacement files
regardless of their temporary names. Inspect the stored records separately
at abandonment and after drain, including records omitted by a reader.
The engine-specific
held-open shutdown check is separate from these natural exits.
For pipe stdout an `O_PATH` handle pins the inode without keeping a
reader or writer open. After group exit the observer checks for residual
bytes and requires EOF; a retained writer fails even if the leader exited.
For file stdout it compares the final size and bytes after shutdown.
For every activity bind each accepted pipe write of its guard, before or
after exec, to the same start, and refuse a kernel copy into that pipe.
Check the queue at held cuts and
require EOF after shutdown. Even draining a duplicate before the final
check cannot undo its write. Decoder, identity and verifier commands must read
the complete supplied bytes and then EOF, even for a refusal. Inherited
Linux syscall-entry filters cover the worker and descendants. A sibling's
`exit_group` or a `SIGKILL` can end a stopped thread before the observer
can read its seccomp entry or `/proc` files, or resume it. Once ptrace
confirms that the task has left a reported stop (`ESRCH`, or its own exit
event), leave it outstanding under the original watchdog. Any other failed
lookup is an error. Require a kernel
exit event followed by terminal wait status (a fatal `SIGKILL` wait can
arrive directly). Any intervening activity fails. Never resume an unread
entry or infer a syscall result from death. Missing writer observations
and required returns still fail. A call on a descriptor that is not open
must return an error. Resolver checks use each stopped
caller's own working directory or directory fd.
The native program syncs its initializer and entry journals
before reading P. Its wire journal is separate from the engine transcript.
The controlled clock cannot advance the monotonic watchdog.
`Observer.watchdog` reports `guard-deadline` offsets for the first signal,
hard kill, both member exits and reporter exit from both guard creation
and launch syscall entry. Require live members before successful guard
signalling, at least 60 s from the later endpoint to the first signal,
and group cleanup by 65 s from the earlier endpoint. Neither exec nor
delivery restarts the clock.

For `mapper-01/timeout`, `mapper-deadline` records the fork-to-exec interval,
then offsets in microseconds from the observed exec stop to the first engine
signal, leader exit, first refusal write and operator exit. Check the silent
mapper is live at the signal syscall, at least five seconds after exec.
Before the refusal reaches stderr, require the leader reaped and the group
gone. Early termination, late exit, wrong exit class, unobserved signals and
incorrect reap order have separate failure IDs. Neither command duration
nor a late delivery of the exit notification establishes liveness.
The first termination may find the mapper at a kernel tracing stop. An
exit already in progress cannot establish liveness. After successful
termination a second signal can race group disappearance; `ESRCH` then
earns no delivery credit. The observed fatal signal still requires its
own successful send. Effect checks compare canonical root and witness
paths, and require a live matching endpoint for internal communication
even during shutdown.

`schedules.py` brackets both real takeover orders, the completed empty
poll at D−1 and the first eligible pass at D or D+1. Every real-time
timer read compares any stored fire time with the first observed byte
from that reader, including reads that only finish after D. Verification uses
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
Negative controls include a read-only store lookup before a stage refusal
and a live guard reporting preparation only after a claim. Preparation
must preserve the original READY decision through either failure.
See [ENGINE.md](ENGINE.md) for staging, test-only seams and gate inputs.
A process kill tests recovery from process death, not a power cut.

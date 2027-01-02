# Rust SDK and resident

Start new portable semantics with the [independent draft](../../conformance/v1/README.md).
Keep the Cargo path separate; [route shared JS work](node-review.md) by
behavior. Never derive conformance answers from a resident.

Work from `sdk/rust/` with the pinned toolchain. For schedule health, start
with `resident/src/ledger/triggers/health.rs` (history and issue selection)
and `resident/src/trigger_status.rs` (presentation). Cover empty history,
pruning, handoff, success age and failed runs. Keep the query read-only.

Use `resident/src/ledger/triggers/tests/health.rs`, then
`apps/tests/native/health.rs`. Update `docs/guides/rust/health.md`. Run
`cargo test --locked -p wharfie-resident` and
`cargo test --locked --release -p resident-apps -- --include-ignored`.
For durable identity changes build the debug fixtures with
`cargo build --locked -p resident-apps` before running
`node --test --test-timeout=60000 apps/identity.test.mjs`.

For transcript cleanup, see `resident/src/native/prune.rs` and its tests.
A busy copy must block pruning even for a replaced attempt. Verify the
retry after unlocking with a duplicate descriptor still open.

Keep native fixture default features independent of SDK all-feature tests.
Use `--workspace --exclude resident-apps` for SDK-wide runs. For changes to
the recurring fixture or public crates, run `python3 -B tests/git_consumers_test.py`,
`cargo fetch --locked` and `python3 -B tests/git_consumers.py` from `sdk/rust/`.
The external consumers clone the committed tree and run with Node blocked.
The JS bridge in `experiments/rust-runtime/` has a separate workspace and
target directory. Check the node-free workflow on both OS families when
changing host startup or native execution. Preserve the first consumer
examples in the Rust guide hubs.

## Staged timer profile (Linux glibc x64)

For [the first proof](../../conformance/v1/driver/ENGINE.md) use
`resident/src/portable/operator.rs` for the reserved `wharfie` argv and
`portable/stage.rs` for the trusted descriptor pin and sealed handler.
`WHARFIE_PORTABLE_DESCRIPTOR_SHA256` must come from the trusted build
before staging. The private directory contains `descriptor.json`, `engine`
and `handler`; give `WHARFIE_DATA_ROOT` its own empty 0700 directory.
For first use the parent must allow the operator to create, rename and
sync a private sibling on **the same filesystem**. Use a directory below
the mount point. Under the root directory flock, initialization checks
the devices, creates the sibling and publishes the complete image by one
rename. An unavailable parent or cross-device publication returns `6 IO`.
An existing bound store needs no sibling. Never stage inside a foreign root.
Only the worker needs `WHARFIE_SETTING_WITNESS`. Never use an installed
application root or run a handler to check whether it is executable.

The mapper has five monotonic seconds from successful exec. A one-shot
clock process waits for the child's POSIX record lock on a private
close-on-exec memfd. Only a successful spawn can use the timestamp.
Neither child setup nor a late return to the operator resets the clock.
Poll stdout and the Linux process descriptor against that one deadline,
including EOF and leader exit. On timeout stop and reap the group before
`2 MAPPER`. Failure of the clock, pidfd or poll returns `6 IO`. A late
reap still removes scratch after accounting for the group. An incomplete
reap leaves it in place. Neither permits admission.

`scheduler::coordinate` prepares a trusted guard before claim. The owner
and guard share one 60-second monotonic preparation deadline, including
stage verification, path exchange and the two readiness challenges.
The two short write transactions wait for competing readers before
checking the private settings directory and confirming a live guard and
channel after each ACK, just before committing the claim and STARTED.
A failed final challenge rolls back the tentative start and
abandons just the claim. A changed stage returns `6 INTEGRITY` even
before path exchange. Descriptor exhaustion, device I/O and loss of the
guard return `6 IO`. Both failures leave the acquired epoch ACTIVE
and work READY.

Like the embedded guard, this one keeps supervising through SIGHUP, SIGINT,
SIGQUIT, SIGTERM, SIGUSR1 and SIGUSR2. Somebody who stops a worker may signal
all its processes, and the drain still needs the guard. Install the handlers
before the guard's first byte, because the worker claims nothing until it
arrives. The application starts with default dispositions and an empty mask,
whatever the worker inherited. So a signal sent to the activity itself still
ends it.

Follow `ledger/portable/worker.rs` for epoch/session fencing, then
`native/guard/portable.rs` for the single release after STARTED. After
commit and any pause, the worker rechecks the session, head and complete
start under a fresh SQLite rollback-journal read transaction. The guard
receives the framed start and confirms its last stage check. The worker
then releases it by writing eight big-endian `CLOCK_MONOTONIC` nanosecond
bytes to the private guard socket in one operation. A partial write grants
nothing. Reject a grant if more than 250 ms elapsed between the sample
and guard receipt, before spawning. Also refuse to spawn five seconds after
the sample, when the worker stops waiting for the launch ACK and drops its
reader. Pin the empty 0700 scratch directory,
recheck it at the challenges and launch, and confirm its original inode
was removed after reap. The worker retains the read lock through the launch ACK, then
drops it before input delivery. Takeover winning before release prevents even
initialization. Takeover after release cannot disable supervision. A dead
owner stays ACTIVE or DRAINING. Inspect first; after confirming owner
death use an explicit takeover with that epoch. A lost claim requeues
with a new generation. A lost start blocks, even if the independent
guard finishes. At 60 seconds from the sample the guard rejects any
further outcome. For a held activity the guard waits until 60 seconds
from grant receipt before group SIGTERM. Both clocks include fork and
exec. Allow up to 250 ms for shutdown before SIGKILL, with cleanup
still due 65 seconds from the sample. Measure terminal arrival from
the nonblocking read, including time spent decoding or descheduled.
Reject a log immediately if the remaining space cannot fit even the
shortest completed frame for this attempt and the next sequence.
As soon as a complete length prefix announces more than the remaining
9 MiB body allowance, begin shutdown even if the body never arrives.
Prefixes are excluded. With 512 body bytes left, `Response::append` must
accept a 512-byte terminal across split header and body reads and reject
513 at the fourth header byte.
On malformed traffic the guard closes input immediately. Even premature
stdout is retained from the first chunk in the same bounded transcript.
The guard drains output for evidence only, allowing natural exit and
reserving time for forced group cleanup and reap in the same five seconds.
EOF does not restart the interval. The guard sends a digest of the delivered
start, ordered response bytes and exit facts over its private socket. A late
wait cannot accept queued success. After guard loss the owner's bounded
orphan sweep grants no settlement authority. Only the matching
bytes go to the ledger and pre-cleanup capture. A live claim or start
must belong to the current non-IDLE epoch; takeover checks it against
the predecessor in the replacement transaction.
`ledger/portable/history.rs` verifies the retained start,
physical transcript, exit facts and projected rows on readback. The private
admission retains the original store, epoch and session; the current
session clears on IDLE. Fresh admission under ACTIVE uses that epoch and
session; DRAINING refuses new admissions. Worker release records the exact
epoch and session digest in `worker_releases` in the IDLE transaction.
Use fresh roots for private SQLite `user_version` 103 (`rust-portable-1`).
Revision 101 lacks `drain_requests`. A known rollback fails; readback of
an ambiguous drain also checks the exact request nonce and predecessor.
A paused drainer can therefore confirm its own release even after later
acquisitions. Direct takeover of DRAINING returns `4 STALE_EPOCH` to that
drainer. Offline admission never writes a worker release.

Revision 102 lacks the private nonce sealed into each new `Admit` event.
In 103, draw a fresh nonce independently of the authorizing session for
each admission, even for the same request in the same millisecond. A draw
equal to the session aborts with `6 IO`. Reject a stored nonce equal to
the session as `6 INTEGRITY` even if the seal matches.

For an ambiguous `start`, verify the seal of event 1 and replay the current
cursor in one snapshot, even after drain, release or takeover. If a new
owner has claimed the run, the creator gets `replayed:false` with
`current.status` set to `CLAIMED`. The private receipt keeps the original
epoch and session digest. Worker readback still requires the same epoch
and session. A move from RUNNING to DRAINING preserves both so the worker
can finish supervision and release to IDLE.

Trace `portable/operator.rs` through `ledger/portable.rs` to the diagnostic
in `portable.rs`. Unavailable storage, including `SQLITE_IOERR` during
projection or pending-row readback, returns `6 IO`. After a matching
admission seal, a missing run, missing projection or malformed history
returns `6 INTEGRITY`. An ordinary read of an absent run returns
`3 NOT_FOUND`. Never resubmit an ambiguous transaction during readback.

`4 STALE_EPOCH` needs a completed comparison against a readable authority
row or a verified run. `Authority::read` and `require_fence` classify a
failed read themselves: unavailable storage is `6 IO`; `SQLITE_CORRUPT`,
`SQLITE_NOTADB`, a negative epoch or a damaged run is `6 INTEGRITY`. The
final `diagnostic` applies the same rule to an unclassified query. Never
attach `Refusal::Stale` as context to a query. The stale-binding cuts count
a rejection only when that comparison is its root cause.

Drain and takeover also return `4 STALE_EPOCH` when there is nothing to
compare yet: the store does not exist, or no start has committed and the
reader shows `"authority":null`. The authority row itself is there from
publication on. A store without it is `5 WRONG_STORE`.

When a step succeeds but the next one can never start,
`History::activate_successor` fails the run in that same event. The output
and the cursor stay at the step that succeeded, and nothing is created for
the next one. The disposition is `ACTIVITY_SUCCESSOR_FAILED` or
`TIMER_SUCCESSOR_FAILED`, and `details.stepId` names the step that could not
start. Only `History::activate` decides this, from the canonical size of
the selected request and the timer's due time. Return every other failure
as an error, so the transaction aborts. Admission refuses an impossible
first step. Replay decides again from the retained rows. See the
[limits and tests](../../sdk/rust/resident/tests/portable/README.md#any-step-before-one-that-can-never-start).

The wall clock can step back after a timer fires. No activity of that run
may then start at a time before the fire. `Worker::ready` skips the run and
takes the next one in the queue. Meanwhile the worker polls as if it were
idle: nothing is claimed or written, no guard is prepared, and a takeover or
drain still gets through. `inspect` shows `READY`. If the clock steps back
between the claim and the start, abandon only the claim, as after a failed
final challenge. The run then waits with its next generation. Never raise a
sample to the time of the fire. Replay refuses a STARTED before it as
`6 INTEGRITY`, but accepts such a CLAIMED. See the
[clock tests](../../sdk/rust/resident/tests/portable/README.md#a-clock-that-steps-back-after-a-fire).

Each authored value has 64 levels to itself, so portable `error.details`
can use all 64. The embedded resident also counts the `error` wrapper and
stops at 63. Keep that limit: after a rollback, an earlier build must still
accept the evidence this one retained.

`ledger/portable/root.rs` checks the whole binding and takes a locked
read-only SQLite snapshot. Recheck a deleted and republished journal;
refuse links, bad modes and incompatible stores with `5 WRONG_STORE`.
Exhausted SQLite waits and unavailable rollback storage return `6 IO`.
If rollback is necessary, the operator first checks schema, binding and
committed authority revision on a private copy of the database and journal.
The external reader refuses a hot journal. Never recover a result from a
loose file. Confirmed output contains application data; keep it and private
observations out of logs and artifacts.

Use [Rust portable](../../.github/workflows/rust-portable.yml) on the
exact candidate. From `sdk/rust/`, the build inputs for the driver are:

- `cargo build --locked -p wharfie-resident --features portable-test --bins`
  → `target/debug/wharfie-portable`, `portable-reader`, `portable-verifier`
  and `portable-probe`. For the real-time runs use the workflow's
  `CARGO_PROFILE_DEV_OPT_LEVEL=1`, `CARGO_PROFILE_DEV_DEBUG=0` and
  `CARGO_PROFILE_DEV_DEBUG_ASSERTIONS=true` so repeated payload checks
  run optimized. Pass `--schema rust-portable-1`. The mutating
  probe is only for disposable offline copies. `identity-rows TRIAL` takes
  a framed synthetic descriptor and reports the actual canonical preimages
  in hex, domain-separated hashes and IDs. `stored-link TRIAL` reads one
  physical ID before and after `mutate TRIAL`, even on a damaged copy.
  `stored-facts TRIAL` returns ordered physical values from the selected
  copy, including duplicate members, without replay or repair. `canonical`
  takes one length-framed raw input and returns the framed canonical bytes.
  See `resident/tests/portable/identity.rs` for the all-table comparison.
- `cargo build --locked -p wharfie-resident --release --features portable --bin wharfie-portable`
  → `target/release/wharfie-portable`. Use `--release` and the same
  external reader. Test controls require both `portable-test` and debug
  assertions.

For the instrumented takeover race, `takeover-acquired` is after the
successor's flushed receipt and before its first eligibility poll. Resume
the old writer while the new one is paused. Its refusal must leave WAITING
at the same head. The instrumented scheduler checks the turn itself:
starting before the pause, deferring, or leaving the first turn without
the matching committed fire fails that invocation. The hit carries no
pass count. `reporter-ready` can challenge a single expected epoch,
session, head, attempt, generation or fence on an otherwise genuine write;
`stale-rejected` follows the writer's refusal, before the intact reporter
resumes. No private credential goes over the control channel.

From a clean repository root on the trusted runner, set `CANDIDATE_SHA`
to the exact checkout and run
`bash sdk/rust/resident/portable-locks.sh "$RUNNER_TEMP/locks"`. Keep
`runtime.lock` and `loader.lock` with the build inputs. Both are SHA-256
manifests over repository-relative source names in Git tree order, shared
by the two profiles. Recheck both using `sha256sum --strict --check`
after building. Supply their absolute paths as `--runtime-lock` and
`--loader-lock` to the independent driver. It measures each actual payload
separately. Pass `--probe` only for instrumented runs and use the matching
contender and fixtures from the joint gate for `--root-inputs`.
On every matching pull request and push to master the focused workflow also
invokes both independent engine commands. Without the joint inputs the judge
must exit 1 for exactly the missing shared-root trials. `driver/preflight.py`
accepts only that refusal and fails the job on any other missing or failed cell.

`resident/tests/portable.rs` and `resident/tests/portable/cuts.rs` exercise
the native witness and real process deaths. `resident/tests/portable/storage.rs`
covers physical rollback and damaged authority. Rust portable also runs the
unchanged Cargo identity suite and selected consumer regressions. These
checks complement the independent driver, node-free and rust-runtime jobs.
Only the joint gate covers cross-engine roots and the complete inventory.
The [local-v1 decisions](../../conformance/v1/decisions.md#local-v1) extend
beyond this timer profile: direct runs and signals, durable log append,
interruption/deadline races, writer holds and reconciliation, admission
pause, successor overflow after a signal or reconciliation, full boundary
and storage fault matrices.

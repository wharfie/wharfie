# Ambiguous COMMIT controls · `blood.m1.3`

The [hosted transitions job](../../../.github/workflows/blood-transitions.yml)
runs these cases in [trials.py](trials.py) on fresh roots. The wrappers
pause **after** SQLite ends the transaction and **before** Blood gets the
result. `L` means SQLite committed. `V` means a commit hook vetoed the
write and SQLite rolled it back. Both paths hide the outcome behind
`SQLITE_IOERR`. Pipes order the writers; the timeouts only bound a failure.

## Admission and authority

`admission_commit` uses the [ledger wrapper](../ledger/probe/faults.c).
While admission is stopped, another process acquires epoch 2 and runs
capture to WAITING 4. The completion case also fires the timer and runs
verify to COMPLETED 8. Require one verified readback (`SIAD`: snapshot,
integrity, authority, receipt joined to cursor). The creator must keep
`replayed: false` and return the advanced `current`, including a null
invocation status at WAITING. An exact replay changes only `replayed`.
Check the original receipt, sole ADMITTED event and acquisition history.
After a hidden rollback, a competing creator can make the same request
and reach WAITING; the first caller must get `IO`.

`worker_commit` checks acquisition and replacement against a competing
session at the same epoch (`STALE_EPOCH`) and an unreadable commit proof
(`IO`). A drain during a lost successful acquisition must return the
actual DRAINING owner. `abandon_commit` checks which epoch wrote the
single abandonment when replacement precedes readback.

## Competing STARTED and settlement

`attempt_race` uses the [attempt wrapper](fixtures/attempt.c) to fork the
single-threaded probe at an idle transaction boundary. This preserves
the private claim or the one collected report and the clock sample.
The peer waits for `V` and the driver's release, drops inherited descriptors
and opens a fresh connection. The test link redirects only the peer's
database arguments. Both execute Blood's writer entry, fence checks,
event creation and COMMIT. The peer exits at successful COMMIT; it cannot
launch or clean up the original guard. The parent reaps it before `C`.

At `C`, check STARTED 3 or WAITING 4. Repeat with a further real takeover
to UNCERTAIN 4 or timer fire to READY 5 before releasing the caller.
`D` compares the proposed and durable event rows in Blood's two history
folds: all coordinates, session and body match, and both the operation
ID and digest differ. Check the lookup's bound run, sequence and seal
against the original proposal. Its count must be `0` and the caller must
get `IO`. Check zero handler entries for STARTED and one entry with the
original transcript for settlement.

For actual lost successes the seal lookup must return `1` even after
advancement. A takeover after STARTED still blocks release with
`STALE_EPOCH`. A committed settlement returns its original WAITING 4
decision after the timer fires. These controls expose only fixed markers
and classifications; keep rows, tickets and transcripts private.

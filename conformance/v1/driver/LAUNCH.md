# Observing release and shutdown

The Linux x86-64 [process observer](processes.py) watches the worker and
its descendants. The [entry contract](../interfaces.md#entry-and-supervision)
orders acquisition, committed STARTED, permission to launch, process
creation and exec. A guard can wait arbitrarily long after receiving
permission, so creation alone cannot establish the first three events.

## Worker to guard

`LaunchAudit` binds the prepared guard to the worker endpoint by kernel
object, including descriptor aliases. `GuardChannel` matches one complete
authorization write against the guard's reads before allowing the original
creation syscall to proceed.

* The [command peer](peer.py) sends `R` on a private pipe.
* The Rust portable guard (`a345a4b2`) uses a Unix stream pair, bound at
  `socketpair` return. The worker queues an eight-byte preparation deadline
  before spawn. The initial handshake exchanges `01` bytes and framed
  cleanup names. Two more challenges precede the claim and start commits.
  `RustChannel` matches the worker's length-prefixed start writes against
  the guard's reads, including short transfers.
  The guard rechecks the stage and replies `01`. Even here it cannot launch.
  After receiving that ready byte the Rust worker samples `CLOCK_MONOTONIC`
  and sends **one eight-byte big-endian nanosecond grant**. This authorizes
  creation. The guard acknowledges spawn separately. Only then can the
  worker send `01` for delivery. Instrumented builds also exchange `01` at
  two delivered bytes. Neither exchange restarts the clock. Check the
  staged attempt ID and match its frame digest to the witness journal.
* The Blood guard (`4d0610de`) re-execs as `wharfie:activity-guard`.
  `BloodChannel` pins the empty start memfd on fd 7 and identifies both
  pipes by inode. The guard writes `R` on fd 9. The worker receives it,
  binds the frame with shrink, grow and write seals, then adds `F_SEAL_SEAL`.
  Only the subsequent atomic token to fd 8 releases the guard. Match the
  token and the guard's actual reads of the sealed frame before creation.
  Plain tokens contain the eight-byte clock. Instrumented tokens add a
  byte: `0` full, `1` no delivery, `2` two bytes, `3` withhold confirmation.
  The last three require a matching cut. Observe the guard writing `D`
  on fd 9 and the worker reading it before the first control hit write.

At the first authorization write require the flushed acquisition receipt
and request an independent STARTED read. Let the worker run while the
reader finishes. Reject overlapping publication or worker mutation through
exec. Repeat the read with the guard stopped at creation and the app
stopped at exec. Preparation challenges can occur under a writer lock;
they never trigger a reader.

`worker.releases` gains a record at the first authorization write, even
before an app exists. A held cut can compare this count with the prior
count for that worker. `observer.release_info[app.pid]` points to the same
record. `begin` and `at` bracket the observer's work at entry to the
grant syscall; `upper` is the earlier observation of its
successful return and the guard's complete receipt. Both must be seen.
`observer.releases[app.pid]` is `at`; `observer.creations[app.pid]` is
the subsequent creation syscall entry. These are monotonic seconds.
`ready_ns` and `grant_ns` retain exact nanoseconds. The sample must fall
between the worker's final ready read (Rust) or final seal return (Blood)
and grant send entry. `gate` records Blood's optional ninth byte.

The standalone Blood library probe supplies a fixture on stdin and
checks the guard image instead of opening a ledger. Require the entire
sealed body to match that fixture. This proves physical handoff only.
Worker commands always require the independent STARTED read. Unknown
handoffs fail closed.

## Independent bounds

For [guard-01](../timer-replay-01.md#guard-01), require both members
live through `upper` + 60 s. A pause between sampling the grant clock
and sending permission cannot count as exercise. Bound successful
termination attempts by 60.5 s and SIGKILL, both exits, confirmed group
reap and reporter exit by 65 s from the grant sample (`at` for the
untimestamped `R` pipe). The 500 ms observation window accounts for
scheduling and tracing. It never extends cleanup. An interval too wide
to prove both bounds fails. `guard-deadline` reports the clock
source, send bracket, signal attempt, syscall return, death and reap.

For [mapper-01](../interfaces.md#mapper-01), start at successful exec.
Require five live seconds, successful termination by 5.5 s, exit before
6 s and group disappearance before refusal. Check every mapper at its
parent's exit stop, before reparenting. Judge adoption disqualifies a
reap even when `/proc` is already empty at refusal.

## Input history

Pin candidate regular files before exec. Track the count and digest of
accepted bytes by device and inode. Each write must grow the file by
the accepted count. Overwrites, truncation, ambiguous concurrent writes
and unobserved transfers invalidate a candidate. Match the actual stdin
at exec, at held delivery cuts and after shutdown. Check live writer
aliases and continue observing the sealed inode through worker exit.
The [regression controls](test_driver.py) exercise the duplex socket
and sealed-file peers through staging, grant and partial-delivery cuts.
They also cover repaired files and a writer reopening the file after the
first final check.

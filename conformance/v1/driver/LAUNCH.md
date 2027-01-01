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
* After receiving that ready byte the Rust worker samples `CLOCK_MONOTONIC`
  and sends **one eight-byte big-endian nanosecond grant**. This authorizes
  creation. The guard acknowledges spawn separately. Only then can the
  worker send `01` for delivery. Instrumented builds also exchange `01` at
  two delivered bytes. Neither exchange restarts the clock. Check the
  staged attempt ID and match its frame digest to the witness journal.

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
`ready_ns` and `grant_ns` retain exact nanoseconds. The clock sample must
fall between the worker's ready read return and grant send entry.

Unknown handoffs fail closed. To support a fork-only guard such as the
Blood process experiment, bind its inherited decision pipe at fork and
verify the eight-byte decision on both endpoints. Add accepting and
premature-send controls before qualifying that transport.

## Independent bounds

For [guard-01](../timer-replay-01.md#guard-01), use the validated grant
clock for all three bounds. Require both members live through 60 s,
successful termination attempts by 60.5 s, then SIGKILL, both exits,
confirmed group reap and reporter exit by 65 s. The 500 ms observation
window accounts for scheduling and tracing. It never extends cleanup.
For the untimestamped `R` pipe require liveness from `upper` and bound
termination and cleanup from `at`. `guard-deadline` reports the clock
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
The [regression controls](test_driver.py) drive a separate duplex peer
through staged-only, granted and partial-delivery cuts. They also cover
repaired files and a writer reopening the file after the first final check.

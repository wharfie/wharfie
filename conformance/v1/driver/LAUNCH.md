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
  creation. After the fork event the guard acknowledges spawn with `01`.
  Require the worker to read that byte before permitting delivery. At the
  first `released` hit write the worker must have read the acknowledgement
  and issued **zero** delivery permissions. At the first `mid-header` hit
  write require exactly one successful `01` permission and the worker's
  receipt of the guard's `01` reply for two delivered bytes. A queued
  reply or a read between fragments of the hit is too late. Neither
  exchange restarts the clock.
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
and reject any in-flight publication. Reject worker mutation from this
stop through exec. Resume the send and observe its successful return or
the guard's complete receipt before starting a private reader. Synchronous
reader startup would otherwise delay observation of both stops. An
independent poll between batches of stops waits for the same evidence.

Keep the worker runnable during the independent STARTED read. Hold the
guard at creation until the read succeeds and **both** transfer stops
are confirmed. Before allowing creation on either staged channel, decode
the whole frame. Replace `fencingToken` with `fenceDigest` computed from
its actual 1..512 UTF-8 bytes; reject an existing `fenceDigest`. Hash the canonical
body and compare with the [committed start](../observations.md#start-and-terminal-bindings)
independently reconstructed by `History` from the attempt, claim, IDs,
selected input and caller. This includes cuts with zero or two delivered
bytes. For full deliveries also match the exact framed bytes against the
witness journal. Repeat the STARTED read with the guard stopped at creation
and the app stopped at exec. Preparation challenges can occur under a
writer lock; they never trigger a reader.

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

## Owner loss during a socket read

In Rust `a345a4b2`, `Prepared::attempt` calls `finish` to wait for guard
exit before `finished` reads the 32-byte seal and EOF. The `socket-plain`
peer starts that read immediately after one delivery permission. Killing
its worker at held entry can therefore leave a read with no syscall-exit
stop. Only on observed SIGKILL of the reading task, with no control channel,
one accepted permission, an executed app and no guard reply yet attempted,
may the observer retire that single pending receive. It credits no bytes
or acknowledgement. A write, required receipt, EOF check following seal
traffic or combined callback still needs its own return stop. The held
entry, exact input, final EOF, group reap and no-retry checks still apply.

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

The [socket watchdog controls](test_driver.py) run `owner-stuck` with
the original transmitted clock for a full minute each. `socket-launch`
must pass. `socket-paused-grant` waits one second between sampling and
sending. Its guard signals within 60.5 s of the sample, leaving less than
60 s of exercise after authorization. Require `exercise-watchdog`.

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

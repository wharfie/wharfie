# Observing release and shutdown

The Linux x86-64 [process observer](processes.py) watches the worker and
its descendants. The [entry contract](../interfaces.md#entry-and-supervision)
orders acquisition, committed STARTED, permission to launch, process
creation and exec. A guard can wait arbitrarily long after receiving
permission, so creation alone cannot establish the first three events.

## Worker to guard

`LaunchAudit` binds the prepared guard's stdin to the worker endpoint by
kernel object, including descriptor aliases. `GuardChannel` compares the
successful sends and reads, including short transfers, before allowing
the original creation syscall to proceed.

* The [command peer](peer.py) sends `R` on a private pipe.
* The Rust portable guard uses a Unix stream pair. Observe both endpoints
  at `socketpair` return. The queued eight-byte deadline and three `01`
  bytes are preparation. The following length-prefixed start authorizes
  launch. Check its attempt ID and, on delivery, match its digest to the
  exact frame journaled by the witness.

At the first authorization write require the flushed acquisition receipt
and request an independent STARTED read. Let the worker run while the
reader finishes. Reject overlapping publication or worker mutation through
exec. Repeat the read with the guard stopped at creation and the app
stopped at exec. Preparation challenges can occur under a writer lock;
they never trigger a reader.

`worker.releases` gains a record at the first authorization write, even
before an app exists. A held cut can compare this count with the prior
count for that worker. `observer.release_info[app.pid]` points to the same
record. `begin` includes a fragmented header. `at` is entry to the send
that completes permission; `upper` is the earlier observation of its
successful return and the guard's complete receipt. Both must be seen.
`observer.releases[app.pid]` is `at`; `observer.creations[app.pid]` is
the subsequent creation syscall entry. All are monotonic seconds.

Unknown handoffs fail closed. To support a fork-only guard such as the
Blood process experiment, bind its inherited decision pipe at fork and
verify the eight-byte decision on both endpoints. Add accepting and
premature-send controls before qualifying that transport.

## Independent bounds

For [guard-01](../timer-replay-01.md#guard-01), require both members live
until at least `upper + 60 s`. Observe successful termination attempts
by `at + 60.5 s`, then SIGKILL, both exits, confirmed group reap and
reporter exit by `at + 65 s`. The 500 ms observation window accounts for
scheduling and tracing. It never extends cleanup. `guard-deadline` reports
attempt, syscall return, death and reap bounds separately.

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
The [regression controls](test_driver.py) include repaired files, partial
delivery and a writer reopening the file after the first final check.

# Blood ledger · dispatch-disabled admission

[Issue #492](https://github.com/wharfie/wharfie/issues/492) implements the
[portable start decision](../../../conformance/v1/interfaces.md#start) through
`ADMITTED` at head 1. An activity is READY with one indexed work row. No
handler is launched. This is a Linux x64 library and focused process proof.
Use **fresh roots** for `blood.m1.2` (`PRAGMA user_version=2`). An earlier
private layout lacks the transaction receipts below. It is refused read-only
with `WRONG_STORE`; this proof performs no migration.

## Calling the library

Include [codec](../codec/lib), [stage](../stage/lib) and [ledger](lib) in the
same Blood workspace. Add the pinned SQLite amalgamation and header to the
staged `ledger` package as in [build.sh](build.sh). See the [consumer
manifest](probe/package.blood) for `allow_ffi` and [probe](probe/main.blood)
for the service boundary. The caller provides `stage.Files`, `ledger.Os`
and `ledger.Sql` in `main`. Admission also uses `std.sys.Clock`.

**Serialize all storage access across the process.** One non-recursive slot
covers `preflight` until it returns, `initialize` through `unlock`, or
`open` through `close`. The slot covers every root, including logical reads
and time between calls on an idle handle. A second entry returns `IO`
before opening any file. `prepare` uses no storage. Use separate processes
for competing operations. The slot never serializes different processes.

Keep a handle on its opening thread and pair each successful acquisition
with one deferred cleanup. Stale and cross-thread calls cannot use the
handle's generation; `close` and `unlock` on such a handle have no effect.
Copies alias the same resource. Do not reenter through signals or callbacks,
fork and use an inherited handle, or operate on the raw services. A separate
SQLite library, foreign code or another fd in the same process is outside
this guard. Even a read-only open and close of the main inode can remove
**all** that process's POSIX locks on it. The host must exclude those accesses.

One start uses:

1. `app = stage.load()?` validates the independent descriptor pin, closed
   declaration, selected engine, actual executing inode and both payloads.
   `ledger.preflight(root, app)?` checks storage read-only before mapping.
2. Map **once**. `item = ledger.prepare(app, workflow, name, input)?` accepts
   the decoded mapped `codec.Value`. It calls `stage.request` to check the
   request and derive all the identities, plan, immutable comparison bytes
   and selected input. A failed mapping cannot initialize a root.
3. In a short helper scope, `p = ledger.initialize(root, app, item)?`,
   `defer { ledger.unlock(p) }`, `ledger.publish(p, app)?`. Return from the
   helper before taking a snapshot or waiting for admission. On an existing
   store `initialize` returns the root lock and repeats the committed
   identity check, including a rollback journal; `p.fresh` is false and
   `publish` does nothing.
4. `store = ledger.open(root, app, true)?`; immediately
   `defer { ledger.close(store) }`. Capture `prior = ledger.observe(store, app)?`
   before the writer lock. `decision = ledger.begin_admission(store, app, item, prior)?`
   is **pending**. Pass the same arguments and decision to
   `ledger.commit(store, app, item, decision)?` before replying. Only `commit`,
   `abort` or the crash-test `flush` may follow while pending. `abort`
   discards a pending transaction. Never commit an aborted decision, use
   it with a different transaction or resend a write on a lost result.
5. For inspect, use `open(root, app, false)` then `ledger.inspect(store, app, name)`.
   Redact `View` explicitly: `Owner.session` is a private capability and
   `admission_digest` a private equality witness. Neither belongs in public
   documents, diagnostics, app inputs or artifacts.
6. `ledger.ready(store, app, token)` returns an indexed candidate only for
   the captured ACTIVE owner. It includes the exact head, plan, step,
   activity and canonical selected value. The later claim must recheck that
   head and token under the writer lock.

Use the same verified `Stage` throughout. All 13 public ledger operations
that accept it call `stage.validate`, directly or through `check_scope`.
`app_id` and `revision_id` are compatibility labels. A mismatch against
the private snapshot gives `INTEGRITY` before trusting either label, even
if the altered revision matches the database. `publish` also checks the
synced anonymous image against the supplied stage. See [commit
outcomes](#commit-outcomes) for the scope of a rejected handoff.

The private probe takes mapped JSON directly. [#496](https://github.com/wharfie/wharfie/issues/496)
owns the mapper process, public operator, worker supervision, attempt and timer
transitions, completed-store links and qualification. Extend the fold and
fences before accepting any prefix beyond READY. The sentinel, probe, gates
and external driver are test inputs only.

## Storage and transaction boundaries

- [Root](lib/root.blood) uses blocking `flock(LOCK_EX)` on the precreated
  owner-only 0700 directory for preflight, initialization and opening the
  verified scope. Return the lock before any file-backed SQL, pager lock,
  contention wait or admission barrier. Reopen without symlinks and compare device and
  inode under the lock. Enumerate from a new file description; accept only
  empty or one owned, single-link 0600 `blood.sqlite3` with its optional
  rollback journal. Unknown members, links and partial bindings fail closed.
  DELETE can unlink the journal between lookup and `getattr`. On a zero
  link count from an otherwise valid journal, look up that name again.
  Only `ENOENT` confirms absence. Check a replacement independently. Four
  consecutive zero-link observations give `IO`. The main DB always needs
  exactly one link. A commit followed by the next writer can also put the
  journal name in one directory stream twice. Look up every repeat; more
  than four give `IO`.
- [Schema](lib/schema.blood) creates the complete empty database in memory.
  On first use, set the `O_TMPFILE` inode to 0600 with `fchmod`, verify
  owner, type, mode and zero links, write the image and sync it. Recheck
  the directory and anonymous file, link once without replacement and sync
  the directory. Leave the caller's umask unchanged.
  Death leaves no name or a complete resumable binding, with no authority.
  The host must support `openat2`, anonymous files, `/proc/self/fd`, directory
  sync and local SQLite locks. There is no fallback to a partial live file.
- A restrictive umask also affects SQLite's journal between `open` and
  `fchmod`. After `BEGIN IMMEDIATE`, membership and the decision fences,
  the writer publishes a zero-byte 0600 journal using the same anonymous
  file and no-replace link, before its first mutation. SQLite reuses that
  inode and owns the journal writes, sync and DELETE. Death can leave an
  empty private journal: reads still see the preceding decision and the
  next writer can reuse it. Never repair a named file's permissions. The
  same type, owner, mode and link-count checks apply regardless of size.
- Identify an existing store with a bounded read-only `pread` before
  opening it through SQLite. Check the fd and directory entry against the
  enumerated device and inode. Close the fd before SQLite takes POSIX locks:
  closing a second fd for that inode could drop the process's locks. No
  filesystem connection requests `CREATE`. Only a verified binding permits
  `SQLITE_OPEN_READWRITE`. Even a reader opened without a journal needs
  pager recovery if a writer dies before a later snapshot. `observe`,
  `inspect` and `ready` require `Os` and `Sql`. Set and verify
  `PRAGMA query_only=ON` for logical readers.
  SQLite resolves the path after the directory lock is returned. With
  `NOFOLLOW` it refuses a symlink in any element, but reports `CANTOPEN`
  for a link, a missing name and a storage failure alike. Look up the root
  and members again: a changed binding gives `WRONG_STORE`, otherwise `IO`.
  If the raw scan sees a journal, release the directory lock and borrow
  a read-only SQLite VFS handle for the committed identity check below.
  Close it before mapping or opening the recovery-capable connection.
  No file-backed SQL runs on that handle.
  Check binding and DDL through SQLite, DELETE journaling, the pinned FULL
  sync default and the 1500 ms busy timeout.
- [Entry](lib/entry.blood) covers the first configuration read, every new
  snapshot, `BEGIN IMMEDIATE` and ambiguous-commit readback. With no active
  transaction, turn off SQLite's internal busy wait and discard cached pager
  pages using `SQLITE_FCNTL_RESET_CACHE`. Borrow the main `sqlite3_file`
  via `SQLITE_FCNTL_FILE_POINTER`. Take its Unix VFS `xLock(SHARED)`.
  **After the grant**, re-enumerate the directory, compare the root and
  main inode, check `SQLITE_FCNTL_HAS_MOVED`, and use `xRead` on that same
  file to recheck the [stable prefix](#why-identify-the-stable-prefix) and
  base tail. Then [check the rollback journal](lib/journal.blood) through
  a read-only descriptor before handing the still-locked file to the pager.
  `BEGIN` alone is deferred:
  force a main read and require READ, or use `BEGIN IMMEDIATE` and require
  WRITE. On success the pager owns release. Restore the busy timeout only
  in the active transaction, including for COMMIT. A denied SHARED or
  RESERVED attempt gives up any transaction and borrowed lock, waits
  outside both locks and retries the entire entry under a monotonic
  1500 ms budget. Check the clock before attempting SHARED on each pass,
  including after an interrupted sleep, and after the lock grants. A caller
  resumed after its deadline gets `IO` even if the blocker has now left.
  No transition or COMMIT is retried by that loop.
  These guarantees depend on the pinned Unix VFS, local SQLite locking
  and cooperating owners. SHARED excludes a conflicting main-file write.
  It cannot stop an owner ignoring locks, replacing files or changing
  directory entries after validation.
- [Transactions](lib/transactions.blood) recheck root and database identity
  across `BEGIN IMMEDIATE`. Resolve an existing name first: exact canonical
  request replays the current checked projection; a different request conflicts.
  New work requires the observed predecessor under the writer lock. Offline
  admission installs the next epoch, inserts all rows and clears the session
  to IDLE in one commit. Live admission keeps the exact ACTIVE session.
  DRAINING refuses new work. See [commit outcomes](#commit-outcomes).
- [Authority](lib/authority.blood) retains a unique private session per epoch.
  The bytes compared are the 64 lowercase ASCII hex characters of 32 random
  bytes. The witness hashes precisely that text. The immutable event and
  receipt retain the original admitting bytes separately from the current
  slot. Ordinary `acquire` has no expected epoch. On a published empty
  binding, ABSENT has no head against which a worker could release.
  Return `NOT_FOUND` and preserve epoch 1 for the first offline admission.
  A retained worker acquisition at epoch 1 gives `INTEGRITY`. Under the
  writer lock, ACTIVE or DRAINING gives `OWNER_ACTIVE` even to a worker
  that saw IDLE.
  A changed IDLE predecessor still gives `STALE_EPOCH`. Explicit replacement
  requires the full observed predecessor and exact expected epoch; a change
  from ACTIVE to DRAINING alone makes the observation stale.
  `draining` preserves the session; `release` compares the slot, run,
  revision, head, continuation and invocation before clearing it.
  The worker must honor the **returned** state: if a competing drain
  has already closed admission during readback, `acquire` can return the
  installed session in DRAINING. It cannot claim work. `draining` commits
  the request; #496 owns waiting for release before a public drain reply.
- [History](lib/history.blood) accepts one event per run. In the same
  snapshot as a read or decision, check SQLite integrity, physical counts,
  session history and every retained receipt. Re-derive plan, run, activation,
  invocation and selected value from the checked stage. Compare the actual
  event and its seal, plan, cursor including stored disposition, invocation,
  and work row. An orphan, inconsistent link or projection fails the entire
  operation. The eligibility index locates work; it cannot authorize mutation.
  This deliberately checks the entire small proof store.

SQL, decisions and recovery policy are Blood code. [sqlite.c](lib/sqlite.c)
adapts SQLite pointers, VFS methods, buffers and a scoped rollback notification;
[linux.c](lib/linux.c) adapts Linux calls, the atomic process slot and thread
storage. The test-only
[gate.c](probe/gate.c) wraps `poll` and forwards the Unix VFS write calls,
reporting only fd, offset and counts after success. The driver interprets
the pages and decides where to stop.

### Commit outcomes

The ledger owns its SQLite connection and rollback hook exclusively.
`begin_admission` leaves a named **inner** savepoint in the pending writer.
Its name binds fresh random bytes to the canonical request, scope, run,
immutable seal, replay flag and complete returned view. Only the hex digest
enters SQL. `commit` checks stage, scope, live writer, directory and binding,
then releases that exact savepoint before attempting the outer COMMIT.
Even two identical replays have distinct handoffs. An unchanged copy for
the same transaction is equivalent. This adds no durable field.

If a handoff fails **before COMMIT on the current live handle**, `commit`
requests rollback of that handle's pending transaction before returning.
A stale decision used during a new writer therefore aborts the new writer.
There is no rollback of a different handle, a prior commit or a transaction
whose COMMIT outcome is unknown. As with any storage failure, close on
error; do not infer rollback from an error reply or retry a mutation blindly.

Around the file-backed `COMMIT` step, the C adapter reports the step result
and whether SQLite invoked its rollback hook. Blood checks both, the
transaction state, autocommit and statement finalization.

- A pending writer after `SQLITE_BUSY` is rolled back. An automatic rollback
  can already have restored autocommit. Either abort forbids acknowledgement,
  even when a second caller immediately drains the same session.
- An I/O result with no remaining transaction and no observed rollback
  requires a fresh verified snapshot. Recheck membership before recovery,
  validate all history, then use the evidence below. If readback fails,
  return an error. Never reapply the transition. An explicit `abort` leaves
  no writer for `commit`.

| Lost result | Required evidence in that snapshot |
| --- | --- |
| Admission | Exact immutable event seal, including the original admission ID, body, session and time. Replacing the owner leaves this proof intact. Two live submissions in the same millisecond get distinct IDs. A replay uses the existing receipt. |
| Acquisition | Exact newly installed epoch and session still held, ACTIVE or DRAINING. A released or superseded capability gives `STALE_EPOCH`. |
| Drain | The caller's `drain_id` on that worker epoch and session. DRAINING can already have advanced to IDLE and a later acquisition. A direct takeover without release gives `STALE_EPOCH`. |
| Release | The caller's `release_id` on that epoch and session, including after reacquisition. Replacement without a release gives `STALE_EPOCH`. |

Generate private IDs from 32 random bytes per attempt. The drain and release
columns start NULL. Fill each once under the original authority fence in the
same transaction as the slot update. Someone else's successful operation at
the same epoch and session cannot supply the caller's ID: return `IO` if
the required proof is missing. Check each acquisition's predecessor against
the preceding final state and the last state against the slot. Keep these
fields out of the canonical request, observations and public replies.

### Why identify the stable prefix?

The hosted cuts below measured a valid new page count before the tail
existed, and `WRONG_STORE` from the old `immutable=1` path. That path
collapsed identification errors into one refusal. The precise internal
SQLite error was not recorded. The fix removes the live pager's view of
file length from the ownership decision.

For `blood.m1.2` the pinned in-memory publication recipe checks that the
image is 21 × 4096 bytes, with distinct b-tree roots occupying pages 2–21.
The catalog and `binding` are table leaves on pages 1 and 2. No pages are
left for children or overflow. Compare those **actual two pages** with the
recipe for this stage, including the rollback-format header, schema cookie,
application and user versions, full catalog (including implicit indexes),
engine, app, revision, schema ID and READY phase. Skip only header bytes
24–39 and 92–99: change counter, page count, freelist, version-valid-for
and last writer version. Check that the final byte of the base image exists.
No header is rewritten. The normal locked snapshot validates the entire
history. An unprovable partial marker or a binding mismatch gives
`WRONG_STORE`. Once both identity pages match, a missing base tail gives
`INTEGRITY` without a journal and `WRONG_STORE` beside one. The transient
25/21 growth window still has its entire base. Short positive `pread`
results advance the buffer and file offsets together. Retry `EINTR`.
Only EOF proves a short prefix or a missing base tail.
Storage errors on open, stat or `pread` give `IO`. SQLite `CORRUPT` (11)
and `NOTADB` (26) give `INTEGRITY` at prepare as well as step, but only
after the check below.

The format forbids DDL, VACUUM, auto-vacuum and binding changes after
publication. A future format must prove its own stable layout. The Python
observer uses `immutable=1` only on quiescent, journal-free stores.

### Damage or a failed read?

SQLite 3.55.0 reports some failed page reads as damage. `unixRead` returns
`SQLITE_IOERR_CORRUPTFS` for `EIO`, `ERANGE`, `ENXIO` and `EDEVERR`. A
running statement changes that to `SQLITE_CORRUPT` (`abort_due_to_error`),
and `integrity_check` lists the page as text (`checkTreePage`).

So before [the SQL helpers](lib/sql.blood) report `INTEGRITY` for either
result, they read the whole main file once through the connection's own
handle. If every read succeeds, report `INTEGRITY`. If one fails, report
`IO`. The read stops after 1500 ms or 1 GiB, and then also reports `IO`:
the damage was not confirmed. This time is in addition to the entry budget.
A fault that clears before this read is still reported as damage.
Judgements about rows that SQLite did return are unaffected.

The read uses `xRead` with explicit offsets. It opens and closes nothing,
takes no lock and never enters the pager or its cache. `unixRead` changes
only the handle's `lastErrno`, which SQLite sets again before each use. We
don't use `SQLITE_FCNTL_LAST_ERRNO`, because a successful read doesn't
clear it. Lines refer to the pinned `sqlite3.c`:

| When it runs | Why it is safe |
| --- | --- |
| A statement is still open | `unixRead` (45430) and `seekAndRead` (45381) use `pread`, so no file position moves under the statement. Cached pages belong to the pager and are not touched. `sqlite3_db_handle` (97004) only returns a field, and `SQLITE_FCNTL_FILE_POINTER` (196844) only returns the pager's handle. |
| A write transaction has changed or spilled pages | Changed pages are in the pager's cache. Spilled ones are already in the file, written under EXCLUSIVE (`pagerStress`, 64974). The read checks only that bytes can be read, not what they say. |
| SQLite has already rolled back | `pager_end_transaction` (62391) and `pager_unlock` (62184) close the journal and release locks, but leave the main file open. Only `sqlite3PagerClose` (64541) closes it. Another writer may be changing the file by then, which doesn't matter for the same reason. |

### What recovery may restore

An interrupted `PRAGMA user_version=2` can leave **physical v2 but committed
v1**. Reading only the main file would let recovery overwrite it and remove
the journal before a SQL check could refuse the old version. Check the
physical binding first. If a journal is present, preflight checks what
SQLite could restore under SHARED, before the mapper runs. Repeat the
check before opening for recovery. Every transaction repeats it on its
own handle, since a writer may have died between any two checks.

For this single-database, FULL synchronous, DELETE-mode format:

- A live RESERVED writer can create a private empty journal or populate an
  unsynced one with zero first byte. Readers can see the committed main
  image. The writer needs EXCLUSIVE to sync a hot header and write the main
  file. Retry on a disappearing journal or a nonzero header with another
  reservation. A retry drops the borrowed lock and repeats both proofs.
- For a hot journal, verify the descriptor and name, original page count
  and presence of the entire original image, including any earlier growth,
  page and sector sizes, record counts and SQLite checksums. Walk each
  sector-aligned header with its own checksum seed, using fixed-size page
  buffers. Compare the original length with the valid page count on the
  logged first page, or the freshly read main header if page one is absent.
  A second record immediately past a segment's declared end with a valid
  checksum for that segment makes the count ambiguous, even for zero.
  Stop when a later aligned sector has no synced header. Old bytes can
  survive there when a writer reuses a journal left by a previous death,
  but never another synced header.
- Under an unsynced header, every complete record must still equal its page
  in the main file. Otherwise a synced header was damaged after SQLite wrote
  that page. If another writer starts reusing the file during this check,
  repeat both proofs.
- Require every logged page 1 and 2 to match the same identity as the
  physical pages, with the same mutable header exceptions. A page absent
  from the journal retains its physical identity. An incompatible image
  gives `WRONG_STORE` with the hot directory intact. Only SQLite performs
  rollback. The locked SQL snapshot still checks the full history.

No database or journal bytes are changed during these checks.

[JOURNAL.md](JOURNAL.md) lists each journal state, the decision taken and
the damage that cannot be told apart from stale bytes.

The [fault tests](holds.py) stop a growth commit and check shortened
rollback lengths with and without a logged page one. They also check
understated counts, incompatible committed bindings before invalid and
valid submissions, and two deaths reusing the same journal inode. SQLite
recovers a disposable witness copy independently. A contender paused
between RESERVED retries must allow a second process to take EXCLUSIVE
with a zero busy timeout.

## Hosted evidence

[Blood ledger](../../../.github/workflows/blood-ledger.yml) checks out the
exact push or PR head, pins toolchain, codec and stage Git trees, uses the
[#511](https://github.com/wharfie/wharfie/pull/511) verified compiler and
SQLite 3.55.0 recipe and checks the link map. The 32-file
[case bundle](../../../conformance/v1/README.md#qualification-unit) from
`db6fcf5b1f06a06fc611e321ef9a23c9c70feb72` must hash to
`fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`.
On a fresh GitHub-hosted Ubuntu 24.04 x64 runner with Clang/LLD 18 and
`strace`, from the checkout root:

```sh
bash engines/blood/ledger/build.sh "$RUNNER_TEMP/blood"
python3 -I engines/blood/codec/checks.py "$RUNNER_TEMP/blood/vectors" conformance/v1
python3 -I -u engines/blood/ledger/trials.py "$RUNNER_TEMP/blood/engine" conformance/v1
python3 -I -B -u engines/blood/ledger/holds.py "$RUNNER_TEMP/blood/engine" conformance/v1
```

[trials.py](trials.py) stages real native files, independently computes the
fixture IDs, controls process pipes, checks exit and stream bytes, and reads
quiescent SQLite files with recovery disabled. It mutates only disposable
corruption copies. Checks cover staging and raw literal refusals, syscall
order, first use by competing Blood revisions, duplicate and conflict races
before initialization and before the writer, both publication deaths, pager
spill, rollback, hot-journal recovery, reply loss, cold reads, live admission,
independent stale epoch/session/head/cursor controls and damaged rows.
Completion order never determines the winner. Temporary files and witnesses
stay on the runner. The cross-engine first-use race and STARTED reporter
cuts require the integrated two-engine gate.

[The focused controls](holds.py) use the ordinary probe for reader lifetime,
publication, absent acquisition, truncation, explicit abort and index damage.
For index damage, two consumers capture ACTIVE 2 and its head, then close
their connections. Change one byte on the `eligible` leaf and compare every
table by a full scan. `quick_check` still passes. On fresh connections call
`ready` and `release` directly so a preliminary `inspect` cannot mask either
result. Require `INTEGRITY` and an unchanged store.

Only a second test executable links [the fault wrappers](probe/faults.c).
It reuses the compiled objects recorded by LLD and has its own measured
payload. The driver checks ordinary admission and readback before injecting
faults. Its private pipe carries only boundary markers. A real SHARED lock
holds off COMMIT until SQLite reports BUSY. A separate commit hook veto
forces SQLite's own rollback. Exercise both the native constraint result and
a simulated lost result. Independently hide the rollback notification too
to exercise the durable comparison. For successful COMMITs, withhold DONE
after verifying autocommit and no remaining writer. Other processes then
drain, release, reacquire or replace before the first caller sees `IOERR`.
Require a fresh snapshot, integrity check, decision lookup and no resend.

To tell damage from a failed read, fail SQLite's own read of page 2, 3 or
20 with `EIO`, and every later read that reaches it. Require `IO`. Change a
byte on page 3 or 20 instead and require `INTEGRITY`. Delay the reread past
1500 ms, or extend the damaged file past 1 GiB, and require `IO` again.

For the journal cuts the wrapped link stops immediately after anonymous
creation, `linkat`, or the Unix VFS's successful `open` before SQLite can
correct the mode. Verify the caller's mask, inode, links, mode and zero
length, then `SIGKILL`. Require the prior image and the next start and
replay. Separately, a pre-opened reader holds its connection across a
growing COMMIT and writer death. A new foreign member must leave the
entire hot directory untouched on each of `observe`, `inspect` and `ready`.
Remove that member and require byte-exact recovery.

The next controls keep separate unqueried and warm handles open before
the writer starts, plus a fresh inspect during the write. Change byte 63
in place after death or introduce a marker or version change **between**
a traced, denied SHARED attempt and `SIGKILL`. Require `WRONG_STORE` with
all bytes, names, inodes and mtimes intact. Undo only that change and
recover the prior database and ACTIVE session. Clean controls must recover
across the same wait. A separate SQLite process allows SHARED and denies
RESERVED. Verify its PID with `F_GETLK` before the edit and after the
snapshot. Only after explicit rollback may the contender retry. Observe
the new VFS prefix read separately from SQL `BEGIN IMMEDIATE`; a changed
padding byte on the binding page still passes SQLite's own integrity check.
In two more cases `SIGSTOP` suspends the contender after a real wait. Let
the blocker roll back, then resume past 1500 ms and require `IO` without
another SHARED attempt.

The wrapped link can also act as a separate fixture writer using the
pinned SQLite object. Stop just before DELETE unlinks the journal and
kill it after the new main image is synced. In the spill cases an unrelated
page occupies the first segment. Check the actual logged pages against the
old database and let SQLite recover a disposable witness copy. Require the
warm reader, warm writer, fresh inspect, start and an opener denied SHARED
before writer death to preserve all bytes, inodes and mtimes if either
committed identity page is incompatible. A matching two-header control
must recover and allow release. Refuse copies with damaged count, checksum
or original size, including a size that would extend the physical file.

After a successful snapshot, repeat the one-byte `eligible` damage on the
same `ready` and `release` handles. Both must refuse without changing
authority. [The misuse probe](probe/misuse.blood) also tries nested storage
entry while another process checks the pending writer's actual RESERVED
byte. Repeat nested entries during publication and verify the flock and
unpublished inode survive. Check stale aliases and wrong-thread operations
on idle and pending handles, including `close` and `unlock`. Reenter the
same store on the owning thread during admission as a separate control.
The [Linux x64 test helper](probe/thread.c) parks the owner on another
stack while a second pthread runs the refused calls, verifies kernel thread
IDs and joins before returning. No TLS check is substituted. The owner
must still publish the same inode or commit and replay its pending decision.
The probe also submits an aborted replay, a different retained receipt, changed
input and altered reply fields, requiring rollback before a new snapshot
on the same connection.

### Regression evidence on pinned SQLite

- [First failing PR run](https://github.com/wharfie/wharfie/actions/runs/53185635612/job/164699127166)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53185631041/job/164699112334)
  at `05f9fa03` used the unchanged `16800eee` library. Two workers observed
  IDLE 1; the loser returned `STALE_EPOCH` against both held states. On
  fresh and previously acknowledged stores, concurrent inspect and the
  first matching inspect after `SIGKILL` all returned `WRONG_STORE`.
- [Corrected PR run](https://github.com/wharfie/wharfie/actions/runs/53186847498/job/164702965709)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53186842108/job/164702948106)
  at `3e7f1491` exercised the same windows. A 4096-byte path grew 21 pages
  to 25. Immediately after the successful 4096-byte write at offset 0 in
  COMMIT, the header declared 102400 bytes while the file was 86016 bytes.
  The change counter matched version-valid-for. The directory was unlocked,
  and the writer held one main-file fd. Concurrent inspect reached a denied
  SQLite read lock before release and then observed the committed READY run.
  The ordinary losers returned `OWNER_ACTIVE`; changed IDLE, explicit
  takeover and drain remained `STALE_EPOCH`. All refusals preserved the
  authority, receipts and store bytes.
- Killing at that offset left a hot journal. Wrong revisions, damaged
  identity copies and invalid mapping were refused before recovery. The
  matching reader restored the previous database byte for byte, including
  a separate trial retaining ACTIVE 2 and its private session. The next
  admission succeeded once, replayed exactly and rejected changed input.
  These are process-death tests, not power-loss or torn-sector simulations.
- [Protected stage PR run](https://github.com/wharfie/wharfie/actions/runs/53187330112/job/164704474469)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53187323459/job/164704453496)
  at `80ab4857` repeated those cuts. [The consumer](probe/labels.blood)
  altered each public label separately with the original descriptor pin.
  All entry points refused the change, including pending offline and live
  commits. The same connection could immediately read a new snapshot.
  The original receipt and session digest still matched on reopen.
- [Review hold](https://github.com/wharfie/wharfie/pull/526#issuecomment-8289284544):
  at `1e880006`, [push](https://github.com/wharfie/wharfie/actions/runs/53190537843/job/164714636774)
  and [PR](https://github.com/wharfie/wharfie/actions/runs/53190543577/job/164714654141)
  reproduced 16 failures against unchanged library `c2b82a18`. Readers
  opened before journal creation returned `IO` after writer death. A real
  unlink gave `WRONG_STORE`; restrictive masks left the anonymous file
  0400 or 0000. Ordinary acquisition from ABSENT succeeded. Storage,
  truncation and prepare failures had incorrect error codes. After rollback
  and a competing drain of the same session, both drainers reported success.
  Index-only damage and successful COMMIT with lost status already passed.
- [Corrected push](https://github.com/wharfie/wharfie/actions/runs/53191251598/job/164716906835)
  and [PR](https://github.com/wharfie/wharfie/actions/runs/53191259871/job/164716935473)
  at `feb7756e` passed the original suite and 29 focused controls with
  library `d24e87b4` and stage `64fc7ae2`. The same IDLE 1 and ACTIVE 2
  handles recovered the exact prior image. The DB and later hot journal
  were 0600 under masks 0277, 0777 and 0000. Only the second drainer
  acknowledged. Successful commits with lost status on start, acquisition
  and drain required verified readback; a second I/O failure returned `IO`
  without repeating the write.
- [Further review](https://github.com/wharfie/wharfie/pull/526#issuecomment-8290026281)
  led to [17 failures](https://github.com/wharfie/wharfie/actions/runs/53194545879/job/164727402209)
  at `919d84c9` on the same library. All three pre-opened readers recovered
  despite an extra member, the identity probe stopped at 19 bytes and
  journal creation under 0277 and 0777 exposed 0400 and 0000 names. A
  hidden rollback followed by a second drain or release at the same epoch
  and session produced two acknowledgements. Several successful transitions
  followed by a new owner state gave `IO`.
- [Storage fixes at `3f5bc016`](https://github.com/wharfie/wharfie/actions/runs/53194984973/job/164728822726)
  left only the nine authority failures. Short reads of 19 + 4096 + 4077
  bytes completed; EOF and EIO after 4115 bytes gave `WRONG_STORE` and
  `IO`. All nine journal cuts passed. Only anonymous inodes had masked
  modes; existing 0000, 0400 and 0644 journals were refused unchanged.
- [PR](https://github.com/wharfie/wharfie/actions/runs/53195679481/job/164731002284)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53195674029/job/164730984968)
  at `c60b2ed9` passed all 70 controls with library `97deaaf3`. The wrapper
  fixed wall time and verified both actual SQL timestamp bindings for
  competing live admissions. Only the committed caller acknowledged. Eight
  inconsistent acquisition histories and 54 isolated corrupt copies failed
  closed. The suite also checks a competing acquisition at the same epoch,
  a release before the acquisition reply, direct takeover after a hidden
  drain rollback and an incompatible version on a hot image.
- [Review hold](https://github.com/wharfie/wharfie/pull/526#issuecomment-8290843781):
  [PR](https://github.com/wharfie/wharfie/actions/runs/53199975826/job/164744655953)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53199971499/job/164744641866)
  at `42ec2ca3` passed the previous 73 controls on library `97deaaf3` and
  failed all 33 additions. All 23 interrupted growth cases changed the
  hot directory, including writers that eventually returned `WRONG_STORE`.
  The new opener held the root lock during contention. Both warm index
  consumers succeeded and release cleared ACTIVE 2. Nested `preflight`,
  `initialize` and `open` each dropped RESERVED. All five invalid handoffs
  succeeded, four committing a new admission.
- At `04ef061c`, [PR](https://github.com/wharfie/wharfie/actions/runs/53204896932/job/164760205512)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53204891646/job/164760189809)
  on library `881c6cb0` reproduced five failures. Three matching physical
  prefixes allowed recovery of incompatible committed versions or binding
  before `WRONG_STORE`. Both stopped contenders succeeded after the deadline;
  release changed the store. The reworked RESERVED proof passed on that
  same library, including the SQL-invisible padding edit.
- [PR](https://github.com/wharfie/wharfie/actions/runs/53205902377/job/164763452224)
  and [push](https://github.com/wharfie/wharfie/actions/runs/53205898090/job/164763440214)
  at `44838326` passed all 128 controls, including the five regressions,
  publication overlap, pending reentry and stale and cross-thread cleanup.
- [Removed guards](https://github.com/wharfie/wharfie/actions/runs/53228655162):
  library `ce9b389d` passed all 167 controls. Eighteen other builds each
  removed or moved one journal, deadline, name or root lock guard, and the
  intended control failed in every one. They ran from a temporary branch.
- [Removed guards after the second review](https://github.com/wharfie/wharfie/actions/runs/53310077410):
  library `59c4a4fe` passed all 187 controls. Thirty-five other builds each
  removed or moved one guard, including the 18 above, and the intended
  control failed in every one. Without the minimum length, a journal that
  claims zero pages crashed the process.

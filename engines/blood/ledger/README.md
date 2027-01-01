# Blood ledger · dispatch-disabled admission

[Issue #492](https://github.com/wharfie/wharfie/issues/492) implements the
[portable start decision](../../../conformance/v1/interfaces.md#start) through
`ADMITTED` at head 1. An activity is READY with one indexed work row. No
handler is launched. This is a Linux x64 library and focused process proof.

## Calling the library

Include [codec](../codec/lib), [stage](../stage/lib) and [ledger](lib) in the
same Blood workspace. Add the pinned SQLite amalgamation and header to the
staged `ledger` package as in [build.sh](build.sh). See the [consumer
manifest](probe/package.blood) for `allow_ffi` and [probe](probe/main.blood)
for the service boundary. The caller provides `stage.Files`, `ledger.Os`
and `ledger.Sql` in `main`. Admission also uses `std.sys.Clock`. Keep a
single connection per process, scoped to its operation. One start uses:

1. `app = stage.load()?` validates the independent descriptor pin, closed
   declaration, selected engine, actual executing inode and both payloads.
   `ledger.preflight(root, app)?` checks storage read-only before mapping.
2. Map **once**. `item = ledger.prepare(app, workflow, name, input)?` accepts
   the decoded mapped `codec.Value`. It calls `stage.request` to check the
   request and derive all the identities, plan, immutable comparison bytes
   and selected input. A failed mapping cannot initialize a root.
3. In a short helper scope, `p = ledger.initialize(root, app, item)?`,
   `defer { ledger.unlock(p) }`, `ledger.publish(p, app)?`. Return from the
   helper before taking a snapshot or waiting for admission.
4. `store = ledger.open(root, app, true)?`; immediately
   `defer { ledger.close(store) }`. Capture `prior = ledger.observe(store, app)?`
   before the writer lock. `decision = ledger.begin_admission(store, app, item, prior)?`
   is **pending**. Pass the same arguments and decision to
   `ledger.commit(store, app, item, decision)?` before replying. `abort`
   discards a pending transaction. `flush` forces pager spill for crash tests.
5. For inspect, use `open(root, app, false)` then `ledger.inspect(store, app, name)`.
   Redact `View` explicitly: `Owner.session` is a private capability and
   `admission_digest` a private equality witness. Neither belongs in public
   documents, diagnostics, app inputs or artifacts.
6. `ledger.ready(store, app, token)` returns an indexed candidate only for
   the captured ACTIVE owner. It includes the exact head, plan, step,
   activity and canonical selected value. The later claim must recheck that
   head and token under the writer lock.

The private probe takes mapped JSON directly. [#496](https://github.com/wharfie/wharfie/issues/496)
owns the mapper process, public operator, worker supervision, attempt and timer
transitions, completed-store links and qualification. Extend the fold and
fences before accepting any prefix beyond READY. The sentinel, probe, gates
and external driver are test inputs only.

## Storage and transaction boundaries

- [Root](lib/root.blood) uses blocking `flock(LOCK_EX)` on the precreated
  owner-only 0700 directory. Reopen without symlinks and compare device and
  inode under the lock. Enumerate from a new file description; accept only
  empty or one owned, single-link 0600 `blood.sqlite3` with its optional
  rollback journal. Unknown members, links and partial bindings fail closed.
- [Schema](lib/schema.blood) creates the complete empty database in memory.
  On first use, write the serialized image to `O_TMPFILE`, sync it, recheck
  the directory, link once without replacement and sync the directory.
  Death leaves no name or a complete resumable binding, with no authority.
  The host must support `openat2`, anonymous files, `/proc/self/fd`, directory
  sync and local SQLite locks. There is no fallback to a partial live file.
- Check the rollback-format header and use SQLite `immutable=1` **only**
  for the never-updated binding and catalog. Require application and schema
  versions, exact DDL, engine, app, revision, schema ID `blood.m1.1` and
  phase READY before a recovery-capable open. No filesystem connection
  requests `CREATE`. Reads are query-only; only a verified existing rollback
  journal permits recovery on read. Verify DELETE journaling, FULL sync
  and the 1500 ms busy timeout. These checks assume private storage shared
  by cooperating processes; they are not authentication against the owner.
- [Transactions](lib/transactions.blood) recheck root and database identity
  across `BEGIN IMMEDIATE`. Resolve an existing name first: exact canonical
  request replays the current checked projection; a different request conflicts.
  New work requires the observed predecessor under the writer lock. Offline
  admission installs the next epoch, inserts all rows and clears the session
  to IDLE in one commit. Live admission keeps the exact ACTIVE session.
  DRAINING refuses new work. A failed commit ends any remaining transaction
  and checks durable state in a new snapshot; no blind resend.
- [Authority](lib/authority.blood) retains a unique private session per epoch.
  The bytes compared are the 64 lowercase ASCII hex characters of 32 random
  bytes. The witness hashes precisely that text. The immutable event and
  receipt retain the original admitting bytes separately from the current
  slot. Ordinary `acquire` requires no held owner. Explicit replacement
  requires the full observed predecessor and exact expected epoch.
  `draining` preserves the session; `release` compares the slot, run,
  revision, head, continuation and invocation before clearing it.
- [History](lib/history.blood) accepts one event per run. In the same
  snapshot as a read or decision, check SQLite integrity, physical counts,
  session history and every retained receipt. Re-derive plan, run, activation,
  invocation and selected value from the checked stage. Compare the actual
  event and its seal, plan, cursor including stored disposition, invocation,
  and work row. An orphan, inconsistent link or projection fails the entire
  operation. The eligibility index locates work; it cannot authorize mutation.
  This deliberately checks the entire small proof store.

SQL, decisions and recovery policy are Blood code. [sqlite.c](lib/sqlite.c)
adapts SQLite pointer and buffer lifetimes; [linux.c](lib/linux.c) adapts
Linux calls and structures. [gate.c](probe/gate.c) wraps `poll` for the
private one-byte rendezvous.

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

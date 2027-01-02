# Publication and admission controls

The [root contract](../interfaces.md#root-01-and-consent-01) separates
initialization from the offline admission decision. These controls use the
existing [cut schedules](../schedules.json) and [engine inputs](ENGINE.md).

## Where the judge observes the store

1. Pin the precreated root. On an independent unarmed start, inspect the
   binding at entry to the publishing task's directory unlock or close.
   An earlier read-only preflight may lock and release the empty directory
   before mapping. Require a complete publication after mapping. Check the
   admitted image before the first reader and again after inspection.
2. At `root-before-publication` the supported implementations have no
   visible member. At `root-published` inspect the paused tree before
   killing the submitter. Preserve that exact tree through death and the
   missing read. Check the next admission against the original binding.
3. At **each** of `admission-before-commit` and `admission-committed`, while
   the submitter is waiting, check the root's device and inode and take
   `LOCK_EX | LOCK_NB` on an independently opened directory fd. Unlock
   immediately. A blocked probe fails `admission-root-lock`. Check rollback
   or the retained admission using the prescribed commands. The peer
   serializes ordinary writers on the current `peer` inode, rechecking
   after waiting and locking the replacement through directory sync.
4. In `first-use-race` park the subject at its post-map directory lock
   entry. Take the driver lock, then let the subject block on it. Follow
   the [two kernel waiter observations](CUTS.md) with the contender's
   original call. A contender blocked at preflight can refuse before
   mapping. Check publication at the subject's lock release, READY after
   both exits, and stability through the subsequent foreign refusals.

## Private adapters

[publication.py](publication.py) checks every reference and candidate
independently. A recursive mode/count comparison alone cannot establish
ownership. Each version has a closed set of roles at the two sampled
states. Pin the inodes within a trial and compare bytes at repeated
observations of the same state. Across trials compare layout separately;
paths, sessions and private bytes can differ.

| Schema | Physical checks at publication and READY |
| --- | --- |
| `peer-1` (synthetic) | One `peer` JSON image. Check the entire empty binding or independently fold the one admitted run and compare it to the observed snapshot. Allow the commit's atomic replacement. |
| [`rust-portable-1` at 84d6f168](https://github.com/wharfie/wharfie/blob/84d6f168375e9f14fbaede81c5279a21a907a563/sdk/rust/resident/src/ledger/portable/root.rs) | `portable-rust/` contains `binding`, `ledger` and an empty `attempts/`. Require application ID 1464881744, user version 103, the reviewed catalog, the ready marker and its digest of that catalog, sole identity row and IDLE authority at epoch 0 or 1. At READY rebuild the whole observation from the rows, including the admitting session. |
| [`blood.m1.3` at 4514b935](https://github.com/wharfie/wharfie/blob/4514b935a5624cbe454aa4580759166adabc0a74/engines/blood/transitions/lib/profile.blood) | One 0600 `blood.sqlite3`. Publication has 29 × 8192-byte pages, application ID 1464222257, user version 3 and just the READY binding. Admission may grow the database and installs IDLE 1. |

For both native versions check the rollback-format header, application
and user versions, complete catalog, engine, app, revision, schema and
row counts for every table. At READY match the sole ADMITTED event to the
winning name, plan, caller and mapped input. In a same-engine race check
`admission-winner` before comparing the complete projections. At every
READY sample that follows a reader, compare the physical admission to
that reader's snapshot, even if an earlier sample had none. This binds
the recorded session to the public `admissionSessionDigest`.

The judge never opens a subject database. It reads the pinned inode and
loads a detached `:memory:` copy with `trusted_schema=OFF`. It checks
integrity and compares the catalog to its own reviewed declarations
before reading any row. The runner needs SQLite 3.37, Python's
`sqlite3.Connection.deserialize` and `setlimit`, and support for the Rust
index on `json_extract`. Both native versions use DELETE journaling on
Linux. A rollback journal can exist during the pending transaction. The
membership checks sample the quiescent publication and committed images.
Neither state has a journal, a second database or attempt files. The
engine reader and history checks remain responsible for the complete
projections across all schedules.

An unknown engine/schema combination or missing deserialize support for
a native store fails `publication-unqualified`. A membership mismatch
fails qualification even when the engine produces it on every run.
Review new private versions against their source before adding support.
Keep store contents, paths and SQLite data off the public trace.

## Blood execution evidence

The execution profile replaces the [admission-only profile](https://github.com/wharfie/wharfie/blob/d2faf42bcd7ab88e29724852843a675140f4bc32/engines/blood/ledger/lib/profile.blood)
at build time. Neither `blood.m1.1` nor `blood.m1.2` qualifies. The
[adapter](blood_facts.py) carries its own reviewed declarations from the
[base catalog](https://github.com/wharfie/wharfie/blob/d2faf42bcd7ab88e29724852843a675140f4bc32/engines/blood/ledger/lib/schema.blood)
and execution profile. It needs SQLite STRICT tables and Python's
`Connection.serialize` as well as `deserialize`. Before querying a copy,
compare the catalog and binding pages to a fresh in-memory reference,
excluding only header bytes 24–39 and 92–99. This pins the implicit
indexes, `eligible` and the actual table definitions. Check integrity and
read each of the 14 tables in rowid order with an independent row limit.

* **Offline READY:** one row each in `binding`, `authority`, `acquisitions`,
  `runs`, `plans`, `events`, `receipts`, `cursors`, `invocations` and `work`.
  The four execution tables are empty. Recompute the [admission seal](https://github.com/wharfie/wharfie/blob/d2faf42bcd7ab88e29724852843a675140f4bc32/engines/blood/ledger/lib/history.blood)
  and bind the request, event and runnable input to the winner. Check the
  admitted session digest and time against the read. Call
  `private_facts.pin_store(t)` here before launching the first worker for
  release WAITING or either effect probe. Keep the root and database
  descriptors and the offline decision through the execution samples.
* **First attempt:** expect two acquisitions, four events and one attempt.
  Compare the exact private fence and canonical start to the physical
  length-prefixed start. Recompute the [event chain](https://github.com/wharfie/wharfie/blob/d2faf42bcd7ab88e29724852843a675140f4bc32/engines/blood/transitions/lib/sequence.blood)
  and compare the stored projections to the independently checked history.
* **Release WAITING:** require one timer, timer work item, capture output
  and [settlement](https://github.com/wharfie/wharfie/blob/d2faf42bcd7ab88e29724852843a675140f4bc32/engines/blood/transitions/lib/evidence.blood).
  Compare the sole transcript BLOB byte-for-byte, including both lengths,
  and check private exit JSON, raw digest and all three evidence digests.
  Independently match the canonical `attempts.settlement` projection.
  Require SQL NULL in that column on abandonment.
* **Live ABANDONED:** for `effect-request` and `effect-request-failed`,
  compare the physical suffix to the prescribed pair. Expect no work,
  timer, output or settlement. Check the private columns even when omitted
  from the reader. Repeat at IDLE after drain, requiring both transition IDs
  and the original event chain. Only the database and its DELETE journal
  are ordinary in-place write targets. A leftover journal fails these
  quiet cuts; the judge never opens a subject database to recover it.

[Guard evidence](private_facts.py) follows the [guard writer](https://github.com/wharfie/wharfie/blob/4d0610de305a552106fab9c0bf428cd3d5688db7/engines/blood/guard/lib/child.blood)
and [cleanup order](https://github.com/wharfie/wharfie/blob/4d0610de305a552106fab9c0bf428cd3d5688db7/engines/blood/guard/lib/collect.blood).
After acquisition, `guard/` persists. Only the attempt identified by the
observed `guard/<32 lowercase hex>/scratch` may remain during cleanup.
Scratch is gone before the receipt. At ACTIVE abandonment a linked `frames`
must be the pinned guard-written inode. Inspect retained descriptors even
after unlink. A separate receipt must also come from a guard write. At
release WAITING the worker may have died between unlink and removal of the
empty attempt directory. After drain the spool must be empty.

At dead-owner `confirm-finish`, [the observer](CUTS.md#private-files)
requires linked evidence. For `user.wharfie.guard`, bind the PID, lengths,
status, digest and physical EOF and group-exit facts to the original
transcript. `groupExited` records physical exit. Withholding the `group`
confirmation must set both `group` and `eligible` false while preserving
the physical proof. The ordinary clean finish requires both flags true.
The independent process observations are still required.

## Rust execution evidence

The [adapter](rust_facts.py) declares the final tables, indexes and
constraints of schema 103 from the [embedded ledger](https://github.com/wharfie/wharfie/blob/84d6f168375e9f14fbaede81c5279a21a907a563/sdk/rust/resident/src/ledger.rs)
and the [portable columns](https://github.com/wharfie/wharfie/blob/84d6f168375e9f14fbaede81c5279a21a907a563/sdk/rust/resident/src/ledger/portable/root.rs).
The `binding` marker carries the store's own digest of its catalog. A
store can reseal that digest after adding a column, so it never replaces
the reviewed declarations. Only spacing between SQL tokens may differ.

Read every row of all 12 tables. Each cell must equal a value that the
judge derived or one that it then checks against the snapshot:

* **Run and authority:** the exact serialized request under the winning
  name, and the revision, epoch, mode and session. The live session's
  digest must match the public owner. After drain the one request and one
  release must carry the digest pinned at the ACTIVE observation.
* **Events:** the owning name, sequence, epoch, step and time columns must
  repeat the public event. Private actions are exactly Admit, Claim, Start
  and Settle or Abandon, with no other field. Claim's nonce must produce
  the physical start's fence. Only Settle has a transcript, equal to the
  complete physical wire. Recompute the [chain](https://github.com/wharfie/wharfie/blob/84d6f168375e9f14fbaede81c5279a21a907a563/sdk/rust/resident/src/ledger/portable/history.rs)
  across every event, action and transcript.
* **Projection and work:** rebuild Observation 1 from these rows, check it
  with the independent history model and compare it to the reader. An
  effect or other record stored in any existing column fails, including
  when the store reseals its own chain and the reader omits the record.

Call `private_facts.pin_store(t)` at offline READY, as for Blood. Later
samples must keep the same root, database, marker and admission.

## Separate guard receipts

`peer-1` and `rust-portable-1` keep `.frames` and `.exit` files outside the
store. Guard writes identify them by descriptor. While the worker is ACTIVE
only those original inodes may stay linked, under their exact names for
this attempt. At IDLE the spool must be empty, including after an
abandonment. No process is left to read or remove it. Blood follows the
same rule.

`groupExited` always records the physical exit. `withhold-exit` withholds
the confirmation from settlement and never changes that fact. ABANDONED
alone cannot prove the withholding, since any other failure gives the same
history. `private_facts.exit_record(data, withheld=True, ...)` accepts:

* A receipt with the three physical facts plus `group:false` and
  `eligible:false`. A guard whose worker settles from the receipt must
  write this form. It applies to the peer.
* The ordinary three facts, only with `raw` and an observed `Confirmation`.
  This applies to Rust. Its [worker](https://github.com/wharfie/wharfie/blob/84d6f168375e9f14fbaede81c5279a21a907a563/sdk/rust/resident/src/native/guard/portable.rs)
  settles from a 32-byte seal on the guard's socket, and its guard writes
  the same receipt in both cases.

Without that observation the ordinary receipt fails. Build `Confirmation`
from accepted syscall results after the `withhold-exit` hit:

| Field | Value |
| --- | --- |
| `sent` | Every byte accepted from the guard's writes to its end of the socket. |
| `received` | Every byte returned by the worker's reads of its end, including peeks and reads already waiting before the hit, or of the `.exit` file. Any byte fails. |
| `live` | Whether the worker outlived the guard. |

Any other read fails `unobserved-confirmation`. On the socket that is every
read that the judge did not record, whatever the call: `preadv2`,
`recvmmsg`, a kernel copy, or an ordinary read by a fork of the worker. On
the `.exit` file it is a mapping or a kernel copy made after the guard's
first write to it. A read of either that is still under way at the sample
fails too, and so does one of the file whose reader died first.

For `live-exit-unconfirmed` sample after the ABANDONED transaction. The Rust
worker reaps its guard before it reads a seal, so a sample at the reap would
also accept an engine that withholds nothing. `sent` must be the complete
SHA-256 of `raw` and the canonical receipt. For `owner-exit-unconfirmed` the
worker must be reaped before the guard can write, and `sent` must be empty.

The owner trial cannot prove that Rust withholds anything. The seal has no
reader once the owner is dead, so an engine without any withholding logic
gives the same evidence. That trial proves recovery after the owner's
death. Only the live trial proves the withholding.

The caller passes `withheld`, `raw` and `confirmation` for both trials. In
the live trial, select the files by their retained descriptors. The worker
may already have unlinked them. Also require both permissions, the header
reply and a recorded delivery at the `withhold-exit` hit.

## Hosted integration for #491

On the Linux glibc x64 runner, after the [witness build](README.md#reproduce-on-github-actions):

```sh
python3 -B conformance/v1/driver/test_publication.py "$RUNNER_TEMP/handler"
```

Run alongside `test_driver.py`, `test_cuts.py` and `run.py controls`.
The focused tests stage both peer winner orders and all ten `root-01`
both-build cases. Disposable SQLite controls cover old Blood versions,
changed private rows, extra captures and effects, same-byte inode swaps,
guard receipts and cleanup. The Rust fixture applies the engine's own
initialization order to a complete schema 103 store. Its controls cover
READY, WAITING, ABANDONED and IDLE, with stores that reseal a false record.
They exercise the judge without adding qualification cells. The two-engine
gate still needs both real builds and its own foreign stores.

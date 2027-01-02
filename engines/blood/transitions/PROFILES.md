# Blood ledger profiles

[Build staging](build.sh) replaces the standalone `profile.blood` and
`package.blood` together. Keep worker operations in their owning profile.

| Profile | Initial image | Work selection |
| --- | --- | --- |
| [Admission](../ledger/lib/profile.blood) `blood.m1.2` | 21 × 4096 bytes | `ready` returns a `Ready` candidate for the dispatch-disabled probe. |
| [Execution](lib/profile.blood) `blood.m1.3` | 29 × 8192 bytes | [poll_work](lib/ownership.blood) returns `Work` and checks the single recovery slot across all runs. |

An ACTIVE worker must recheck that slot under the writer when claiming a
prepared activity or firing a due timer. A live admission can change which
run sorts first. Replacement abandons only the occupied attempt and leaves
the other run's events, cursor and work intact. Across a drain, retain the
original ACTIVE token: `poll_work` reports DRAINING and `finish_drain`
requires an empty slot. See the [worker handoff](README.md#worker-handoff).

`spool` requires a writable execution connection. A logical reader can
recover a verified hot journal on a normal read. Its `query_only` flag
makes `spool` return `IO` before writer entry or directory creation. The
guard directory must be owned, 0700 and opened without following links.
A symlink or non-directory gives `WRONG_STORE`; an I/O failure gives `IO`,
including when `mkdirat` fails on a fresh root and leaves no child to open.

The [profile controls](trials.py) trace inspect, start and acquisition in
both directions on clean and hot roots, including an execution root with
`guard/`. They also exercise [rollback identity](../ledger/README.md#what-recovery-may-restore)
with a matching physical prefix and 8192-byte before-images in a later
journal segment. Recovery on a disposable copy shows what SQLite would
restore. The original must survive refusal unchanged and recover byte for
byte after restoring the valid journal.

Further controls repeat the ledger's [journal proof](../ledger/lib/journal.blood)
with 8200-byte records, from Blood's own spilled admission or a stock
SQLite writer that dies before COMMIT:

- Zero the first or second synced header above main pages already written.
- Damage a header whose page was restored in main. Only a later synced
  header shows it.
- Reuse a cold journal between the header and its first record. The proof
  must start again and accept.
- Put the journal magic in the last eight bytes. Accept it beside a live
  reservation, where the end still moves. Refuse it without one.
- Put the magic in page data, on a sector boundary and off one. Accept
  complete cold records, a shorter reuse of the same file and a hot journal
  over that stale tail. Refuse the last with its header zeroed.

A verified transcript is framed UTF-8 JSON and cannot contain the magic.
The last case writes it to unallocated bytes of the transcript's page, so
every row still verifies. It does not cover the magic exactly where the
next header would start, which the ledger refuses.

The proof also relies on [checked entry](../ledger/lib/entry.blood), which
empties SQLite's page cache before each transaction. The controls scan the
sources: a new `BEGIN`, or a function that uses the connection before
`begin_read` or `begin_write`, fails them.

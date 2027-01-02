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
A symlink or non-directory gives `WRONG_STORE`; an I/O failure gives `IO`.

The [profile controls](trials.py) trace inspect, start and acquisition in
both directions on clean and hot roots, including an execution root with
`guard/`. They also exercise [rollback identity](../ledger/README.md#what-recovery-may-restore)
with a matching physical prefix and 8192-byte before-images in a later
journal segment. Recovery on a disposable copy shows what SQLite would
restore. The original must survive refusal unchanged and recover byte for
byte after restoring the valid journal.

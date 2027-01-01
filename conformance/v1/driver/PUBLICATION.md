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
| [`rust-portable-1` at 471e49d0](https://github.com/wharfie/wharfie/blob/471e49d0dbcd9f6e420b42185901ce70970d736f/sdk/rust/resident/src/ledger/portable/root.rs) | `portable-rust/` contains `binding`, `ledger` and an empty `attempts/`. Check the ready seal, recomputed catalog digest, sole identity row and IDLE authority at epoch 0 or 1. |
| [`blood.m1.1` at 8b9fc42a](https://github.com/wharfie/wharfie/blob/8b9fc42a6fe749f3ff1b9c4cac6ac446ccec0002/engines/blood/ledger/lib/schema.blood) | One `blood.sqlite3` with the READY binding. The published image has 21 pages and no authority row. Admission may grow the database and installs IDLE 1. |

For both native versions check the rollback-format header, application
and user versions, table and explicit index names, engine, app, revision,
schema and row counts for every table. At READY match the sole ADMITTED
event to the winning name, plan, caller and mapped input. In a same-engine
race check `admission-winner` before comparing the complete projections.

SQLite operates on detached copies read from the pinned files. The runner
needs Python's `sqlite3.Connection.deserialize` and support for the Rust
index on `json_extract` with `trusted_schema=OFF`. Both native versions
use DELETE journaling on Linux. A rollback journal can exist during the
pending transaction. The membership checks sample the quiescent publication
and committed images. Neither state has a journal, a second database or
attempt files.
The adapter covers these states only. The engine reader and history
checks remain responsible for the complete projections.

An unknown engine/schema combination or missing deserialize support for
a native store fails `publication-unqualified`. A membership mismatch
fails qualification even when the engine produces it on every run.
Review new private versions against their source before adding support.
Keep store contents, paths and SQLite data off the public trace.

## Hosted integration for #491

On the Linux glibc x64 runner, after the [witness build](README.md#reproduce-on-github-actions):

```sh
python3 -B conformance/v1/driver/test_publication.py "$RUNNER_TEMP/handler"
```

Run alongside `test_driver.py`, `test_cuts.py` and `run.py controls`.
The focused tests stage both peer winner orders and all ten `root-01`
both-build cases. Legacy, wrong-schema and partial-marker inputs and
minimal SQLite examples exist only in temporary test directories.
They exercise the judge without adding qualification cells. The
two-engine gate still needs both real builds and its own foreign stores.

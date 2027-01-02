# Prepare the four foreign roots

[Root-01](../../interfaces.md#root-01-and-consent-01) needs fresh inputs on
each engine and build. This module prepares `fixtures` for the private
`--root-inputs` document. It never invokes the portable engines, decides a
trial, supplies a contender or emits a qualification receipt.

## Handoff to [#500](https://github.com/wharfie/wharfie/issues/500)

On Linux glibc x64 use the gate's measured Node executable, checkout with
`npm ci`, and unchanged `fixture-steady-file` executable (build below). Put
the checkout's `conformance/v1/qualification` on the trusted Python import
path. Set umask 077 before creating the READY store. Use a fresh, private
0700 workspace for each call. Every input tree must have mode 0700 on
directories and 0600 on single-link regular files, including the SQLite
database and any separate binding. Reject a mismatch before copying.
Supply **absolute
paths**; `out` must be absent under a private parent, outside the admission.
Never point this at an installed store or a developer's data.

First make a fresh offline `check` admission with the actual selected stage
and ordinary input P. Verify the receipt, complete READY observation and
IDLE epoch 1 using the independent driver. Keep this trial `t` alive but
quiescent: all commands and database handles closed, no worker, no journal.
Pin `contents(t.root)` there. Supply the expected IDs from the selected
descriptor and locks, independently of the retained store. Revision (`wrv1_`),
run (`wfr_`) and plan (`wfp_`) IDs must each encode 32 bytes as 43 unpadded
base64url characters with zero trailing pad bits. The producer checks this
spelling before comparing the selection with the store. For the
[#491 interface at a3086a8f](https://github.com/wharfie/wharfie/blob/a3086a8f883c7e51421c86da5a7024f55bdbd81f/conformance/v1/driver/ENGINE.md):

```python
from foreign import prepare

ids = t.ids
with prepare(out, ready=t.root, members=contents(t.root),
             engine=t.build.engine, schema=t.build.schema,
             app=ids.app, revision=ids.revision, run=ids.run, plan=ids.plan,
             path=t.path, node=node_exe, cargo=fixture_steady_file) as batch:
    before = batch.verify()
    inputs = {"fixtures": batch.fixtures, "contender": real_opposite_build}
    # Gate: write inputs once as private 0600 JSON outside out. Decode that
    # exact file strictly and pass its fixtures to verify before and after
    # the selected #491 driver invocation. Preserve the actual driver exit.
    after = batch.verify(inputs["fixtures"])
```

`members` maps every relative member name to `(st_mode, sha256)` including
file type bits; a directory's digest is `None`. `batch.fixtures` rechecks
the source and all four directories and returns a new name → absolute
directory string mapping. `verify(fixtures)` also rejects relabelled,
missing, duplicate-path or extra inputs. `verify()` returns the selected store, run, plan,
wrong schema and complete inventories (relative names, modes, byte lengths
and SHA-256). Retain this evidence with the candidate. Context exit repeats
the check even on failure. Any exception invalidates the entire batch;
discard the workspace after use, including on partial creation.

Run serially with exclusive control of the workspace, tools and process
descriptors. Keep `/proc/self/fd` available. Each capture checks for open
regular files by device and inode **before** opening a member. Closing a
second descriptor can release the producer's own SQLite locks, which
`F_GETLK` cannot see. The driver's `O_PATH` inode pins may stay open.
Directory walks refuse links in any component, non-private members, shared
files, special files and conflicting POSIX locks held by other processes.
Each tree is bounded to 16 MiB, 96 entries including its root and depth 10.
Copies use exclusive creation from pinned bytes. The producer checks original
trees, including inode and timestamp changes. The driver separately checks
the **copies it probes** for unchanged membership and bytes after each command.
Keep the real opposite engine in the same build mode, both contention orders,
four driver executions, candidate provenance and result aggregation in #500.

## What each directory contains

For these ordinary `check` inputs and legacy replies, JSON numbers are
nonnegative safe integer tokens. Reject duplicate keys and distinguish
booleans from integers at every nesting level. Both engines must store the
[observation time](../../observations.md#committed) as a SQLite integer
from 0 through 9,007,199,254,740,991 ms. Rust's `observedAtUnixMs` must
match that column exactly.

For `rust-portable-1` the offline source must have SQLite `user_version` 103.
The private admission contains exactly `action` (`Admit`), `store`, `session`
and `nonce`. The session and nonce must be distinct strings of 32 lowercase
hexadecimal characters. The projection's `admissionSessionDigest` must equal
the SHA-256 digest of the session text.

* `legacy-node`: use the `steady-file` control path from
  [`local-app-storage.js`](../../../../src/host/local-app-storage.js):
  `applications/steady-file/state/control`. Drive the existing
  [writer](../../../../test/fixtures/local-store-host-child.js) and
  [reader](../../../../test/fixtures/local-store-host-reader.js) as separate
  Node processes. Both use `createControlDBClient('lmdb', {path, ...})`.
  The writer seeds `records`, closes and removes its temporary local socket
  before capture. Preserve all closed bytes. The reader finds `item/s-a`
  and repeats two reads on the disposable original. Only the contents,
  length, mtime and ctime of the existing native `lock.mdb`
  may change there. Recheck the other files and directories by bytes,
  inode and metadata, ignoring access times. The LMDB open recorder must
  report exactly one native open at the expected path per process,
  writable then read-only.
* `legacy-cargo`: `fixture-steady-file wharfie start --name check -- input`
  in an empty environment with private paths. A separate `inspect` must
  agree and leave all members unchanged. Check the retained v4 SQLite
  request, IDLE 0 authority and READY queue in `wharfie/app-steady-file-rs.sqlite3`.
* `other-schema`: check the admission on a detached SQLite image. Keep
  application, revision, DDL, numeric version, history, projections and
  work bytes intact. Change only the last digit of the private schema ID
  on the binding leaf to `0`, plus Rust's external copy. Independently
  decode the changed binding and recheck the original admission.
* `partial-marker`: start again from the original bytes. For
  [`rust-portable-1` (103)](https://github.com/wharfie/wharfie/blob/2f658c48b7cebcd1e6fcb10815fb0bae5258570e/sdk/rust/resident/src/ledger/portable/root.rs)
  truncate only `portable-rust/binding` inside `"ready"`. For
  [`blood.m1.2` (2)](https://github.com/wharfie/wharfie/blob/1d555623/engines/blood/ledger/lib/schema.blood)
  and [`blood.m1.3` (3)](https://github.com/wharfie/wharfie/blob/d2faf42b/engines/blood/transitions/lib/profile.blood)
  keep the exact prefix of `blood.sqlite3` ending one byte before the end
  of binding page two: 8191 or 16383 bytes respectively. Cutting after the
  complete identity pages instead would test a damaged tail. Version 3
  has 29 base pages and four empty transition tables; version 2 has 21.
  Other layouts require an explicit adapter.

## Reproduce the input controls

The [scoped Actions workflow](../../../../.github/workflows/portable-foreign-roots.yml)
uses the repository's Node and npm pins, Rust 1.100.1 and Python with
`sqlite3.Connection.deserialize`. Its pull request and push filters include
`src/storage/**`, `src/host/**` and `src/contracts/**` to cover the LMDB
loader, layout checks and their dependencies. From a clean hosted Linux checkout:

```sh
npm ci --no-audit --no-fund
cargo build --manifest-path sdk/rust/Cargo.toml --locked --package resident-apps \
  --bin fixture-steady-file --target-dir "$RUNNER_TEMP/foreign-target"
export FOREIGN_NODE="$(node --print process.execPath)"
export FOREIGN_CARGO="$RUNNER_TEMP/foreign-target/debug/fixture-steady-file"
python3 -I -B -S conformance/v1/qualification/foreign/tests/test_foreign.py -v
```

The controls create real legacy stores. The portable images in
[`tests/images.py`](tests/images.py) are reduced synthetic layouts with
sample identities and seals. They exercise the adapter, byte differences,
copy handoff and refusal paths. The controls check the interior alphabet and
every final base64url character for all three IDs, then try well-formed IDs
that disagree with the store. Fresh images isolate Rust versions 102 and
104, private fields and receipt bindings on both engines, duplicate keys
with correct final values, counter types and observation time boundaries.
All three handoffs retain `O_PATH` pins. A separate process checks that
refusing a local SQLite reader preserved its lock. Other controls alter
the observed legacy replies or exit codes, replace `data.mdb` or the Cargo
database with an identical copy or change its timestamp after the read.
Capture controls cover both sides of the tree limits and public directories.
These images cannot establish a valid engine history. The gate must supply
the actual checked admission for each invocation.

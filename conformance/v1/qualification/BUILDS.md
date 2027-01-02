# Build the paired M1 subjects

From the repository root on a fresh **Ubuntu 24.04 x64** runner:

```sh
bash conformance/v1/qualification/build.sh "$RUNNER_TEMP/paired"
```

Check out the exact PR head or selected push commit and export its full
lowercase `CANDIDATE_SHA`. The same commit must contain both portable
engines, including Blood's `probe` package and build step. Keep the checkout,
runner tools and output parent under exclusive workflow control. Supply a
new absolute path outside the checkout. Discard the directory on any error.

## Provision before building

* Use glibc 2.39, Clang and LLD 18.1.3 under `/usr/lib/llvm-18/bin`
  (install `lld-18` if missing), the runner's native build tools, Git,
  Bash, Python 3.11+, curl, OpenSSL, tar and unzip. Allow outbound access
  for Cargo and the [locked Blood and SQLite downloads](../../../experiments/blood-runtime/toolchain/lock.sh).
* Run `rustup toolchain install 1.100.1 --profile minimal --no-self-update`.
  Leave rustup and the runner's Go distribution on `PATH`. The build selects
  that Rust version, requires a released `go1.N.P` and disables Go toolchain
  switching, module downloads and cgo. Use the same Go installation for
  collection. No restored build caches or generated files in the input trees.
* For subsequent [foreign roots](foreign/README.md), supply Node from
  `.nvmrc`, the pinned npm and `npm ci` with the native LMDB adapter. Node
  provisioning and measurement belong to the coordinator.

## Hand off the cold files

After `build.sh` exits successfully and removes `.work`, call
[`build_verify.verify`](build_verify.py) in the trusted producer. Supply
the canonical absolute `Path` passed to the build, the independently
verified checkout SHA and `mode` (`pr` or `promotion`). Keep the checkout,
build directory and measurements private and immutable for the attempt.
Put this directory on the trusted Python import path.

```python
import build_verify
import plan
import subjects

index, _ = plan.prepare(mode)
timing, builds, toolchains, handlers = build_verify.verify(root, candidate, mode)
expected = subjects.measure(index, builds, toolchains, handlers, timing["go"])
```

`timing` is the complete verified `timing.json` object. Keep it for
comparison on recheck. `builds` and `toolchains` are keyed by
`(engine, build_kind)`; `handlers` maps each variant to an absolute `Path`.
For [READY inputs](READY.md) pass `builds[engine, kind]`, `builds[other, kind]`,
the measured Node path and `root / "fixture-steady-file"` after the private
directory argument. The namespaces start at the ordinary 2000 ms stage in
both modes. Promotion adds the 60000 ms partition with the same handler.
On any error, including `compare.Rejected`, discard the attempt.

1. Keep `rust/` and `blood/` intact. Each contains `test`, `release`,
   `reader`, `verifier`, `probe`, `runtime.lock`, `loader.lock` and
   `toolchain.json`. Measure [subjects](SUBJECTS.md) before collection.
   Use the reader for both builds; supply the verifier and probe only for
   `test`. Pass the SHA-256 of each engine's exact toolchain JSON bytes for
   both of its builds. Keep source locks and toolchain records separate.
2. Share `handlers/ordinary` across both engines, builds and delays.
   [The reviewed PR plan](plan.py) selects all 26 names. Each is a separate
   `go build -trimpath -buildvcs=false` of the pinned witness. Ordinary
   keeps the empty default. Each of the 24 wire trials and `mapper-timeout`
   uses `-ldflags "-X main.variant=$name"` as in [wire.py](../driver/wire.py).
   Check the measured `go` version against the driver header.
3. Use `fixture-steady-file` directly as `cargo` in `foreign.prepare`.
   This is the unchanged `resident-apps` debug binary in a separate Cargo
   target directory, with the existing `wharfie start --name check -- input`
   and `wharfie inspect --name check` CLI.

Rust uses separate `--locked` Cargo targets for `portable-test` (dev,
debug assertions enabled, opt-level 1, debug info off) and `portable`
(`--release`, operator alone). Check for the control channel in `test`
and reject private markers in `release`. The unmodified Blood assembly
uses disjoint Git archives, checks the release guard and excludes the
instrumented overlays. These checks supplement the driver's required
[release control probe](../observations.md#release-control-probe).

All five Blood units have a `probe/` package directory. The warm pass
reuses `unit-probe/probe` for `probe.main`. Both passes check the staged
[offline program](../../../engines/blood/portable/PROBE.md), its stage
`rows.blood`, the `damage.blood` and `physical.blood` ledger overlay and
the SQLite page-table option. Only `unit-probe` gets these additions.

## Evidence and limits

The build checks HEAD, tracked changes and extra input files, including
ignored ones, before building and after each pass. It pins the Blood
toolchain tree and witness blob from the Blood portable workflow and
rechecks both engines' source locks against the checkout. The coordinator
still owns suite, run, attempt and producer provenance and all verdicts.

`toolchain.json` records come from the builder independently of engine
reports. Both include the platform, glibc, build recipe digest and Go
version and driver/compiler/linker hashes. Rust adds verbose versions,
the selected binaries behind rustup, a digest over the sysroot `lib`
file inventory, `Cargo.lock` and host `cc` and `ld` hashes. Blood adds
its assembly digest, archive and SQLite hashes, versions and the verified
compiler, sysroot, standard store, LLVM drivers, shared libraries and lock
fingerprints. The workflow trusts the hosted image and tool installers;
these records cannot authenticate a compromised builder.

`timing.json` is compact JSON with a final LF. It contains `schemaVersion`
1, `candidateSha`, `platform`, `go`, `sha256` (relative filename → digest
for the 43 retained inputs), `coldNs` and `warmNs`. Each timing object has
positive integer monotonic wall nanoseconds for `handlers`, `rustTest`,
`rustRelease`, `fixture`, `blood` and their sum `total`, in that run order.

* **Cold:** start with private empty Go and Cargo caches and fresh targets.
  The 26 compilations share Go's cache within the pass. Cargo shares the
  registry across its three targets. Blood includes installation, downloads,
  staging, five traced builds and assembly checks.
* **Warm:** repeat the Go builds to fresh outputs and the Cargo commands
  against their populated targets (a no-op build is possible). Repeat all
  five traced Blood compiler calls on the same staged workspaces, verified
  installation and cache, writing fresh outputs. The pinned wrapper keeps
  `BLOOD_OBJ_CACHE=0`; this saves setup and makes no assumption about cache
  hits. Every warm executable must match its retained cold copy byte for byte.

These are serial build samples on one host, with timer process overhead.
They exclude runner provisioning, separate evidence checks, collection and
upload. Filesystem caches are uncontrolled. Use workflow timings for total
runner minutes and critical path. No independent clean rebuild or release
qualification is implied.

## Independent checks

`verify` reads only the checkout and the completed build. It requires
exact directory membership and ownership, mode 0700 for directories and
executables, and 0600 for records. It rejects links, non-regular files,
duplicate file digests and changes during measurement. It checks ELF64
x86-64 headers and the operator control marker, recomputes the 43 hashes,
and checks both timing sums, the candidate, target and common Go version.
All three JSON files must use the exact sorted compact encoding with final
LF and fit in 64 KiB each. Each source lock must fit in 1 MiB.

The verifier independently rebuilds all four manifests in Git tree order
from the clean checkout, using the source selections of the
[Rust lock script](../../../sdk/rust/resident/portable-locks.sh) and
[Blood assembly](../../../engines/blood/portable/build.sh). Missing,
reordered or extra entries fail even if every listed checksum is correct.
The Blood locks exclude the offline probe and instrumented overlays.
The Rust runtime lock covers the entire resident source tree; the loader
lock covers eight selected files. Each engine shares its locks across modes.

The toolchain checks cover versions, fingerprint fields, agreement on Go
tools, the paired recipe, Cargo lock, Blood assembly and locked compiler,
sysroot, archive and SQLite digests. The trusted build measures installed
tools and elapsed time. The same Go tools serve both builds, but installed
tool fingerprints must be distinct from all 43 retained files. The paired
check also separates Node from the legacy Cargo fixture, built images,
tool components and judge programs. The verifier cannot authenticate the runner or
recover deleted compiler installations. The coordinator must tie the
successful build to the checkout and workflow attempt and recheck the
inputs after collection. Keep driver reports separate from these checks.

On a hosted Linux runner with Python 3.11+, the synthetic checks exercise
both measurement modes and READY staging without running any subjects:

```sh
python3 -I -B -S conformance/v1/qualification/test_build_verify.py -v
```

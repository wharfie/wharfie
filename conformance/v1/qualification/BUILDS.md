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

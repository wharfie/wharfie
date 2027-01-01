# Blood feasibility probes

Experimental Linux x64 builds for [#486](https://github.com/wharfie/wharfie/issues/486).
The compiler check stands alone so the process probe can use the same pin.

## Reproduce on GitHub Actions

On a fresh GitHub-hosted `ubuntu-24.04` x64 runner with `clang-18`,
`lld-18`, GCC 14 startup objects and Python 3, from the checkout root
(the storage checks also use `strace`, Docker, OpenSSL and unzip):

```sh
tools="$PWD/experiments/blood-runtime/toolchain"
storage="$PWD/experiments/blood-runtime/storage"
root="$RUNNER_TEMP/blood"
bash "$tools/verify.sh" "$root"
bash "$storage/build.sh" "$root"
bash "$storage/relocate.sh" "$root"
/usr/bin/time -v python3 -I "$storage/trials.py" "$root/host"
```

The [workflow](../../.github/workflows/blood-sqlite.yml) checks out and
checks the exact PR head or push/dispatch SHA. Two separate runners use
different staging paths, empty homes and no restored caches. The comparison
job diffs `digests` and both `*.trace/recipe` files byte for byte: the lock,
archive, compiler, store, LLVM drivers and libraries, sources, normalized
Clang and LLD commands, selected link inputs and both executables. Each
lane retains the raw arguments, compiler fingerprints, link maps, binding
results, sync trace and trial transcript for seven days. Temporary paths,
PIDs, timing and race outcomes can vary. See [#486](https://github.com/wharfie/wharfie/issues/486)
for results by commit.

## Compiler handoff

`verify.sh` downloads the [Anomaly Blood 0.0.30 release](https://github.com/anomalyco/blood/releases/tag/v0.0.30)
and checks its Linux x86-64 archive against [the lock](toolchain/lock.sh)
before unpacking. For both Blood and SQLite, [the unpacker](toolchain/unpack.sh)
first runs its normal extraction path on a corrupted copy with the real
pin. Require a digest refusal and no destination. The release bundles
the native compiler and `std-store`; the
pin covers both, rather than rebuilding Blood itself. Source:
[c28f0905](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309)
([MIT](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/LICENSE),
[third-party notices](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/THIRD-PARTY-NOTICES.md)).
The compiler needs a Haswell/Zen or newer build CPU.

For another package, run `bash "$tools/install.sh" "$root"` once in a
fresh location (or reuse `verify.sh`'s installation). From the staged
package directory run `bash "$tools/build.sh" "$root" app.main "$root/app"`
with the actual qualified entry and output path. The build uses a private
cache, a clean environment and the local compiler with switching disabled.
Keep all downloads, stores, staged packages and executables outside Git.

`install.sh` publishes `verified` only after the digest, extraction and
version checks succeed. `build.sh` rechecks the pinned compiler and sysroot
bytes and compares the current lock, store inventory, Clang, LLD and
their resolved `libLLVM` and `libclang-cpp` bytes to that receipt in a
clean environment. Negative controls remove the receipt or store, change
individual lock and library digests, and replace the compiler with a
marker that must never execute. Use a new root
after a pin change. This is a consistency check in a private build directory.

Target: `x86_64-unknown-linux-gnu`, explicit `-march=x86-64`, glibc 2.39
qualification floor, Clang and LLD 18.1.3. Use the pinned compiler's
[ELF link policy](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/link_policy.blood)
(`--gc-sections`, `--build-id=none`, `-z relro -z now`, as-needed
`-lm -ldl -lpthread`), with LTO and packed relative relocations off and
symbols retained for inspection. `--trace` records Clang and LLD arguments,
a map and an ephemeral LLD `--reproduce` archive. [Recipe checks](toolchain/recipe.py)
match ordered arguments, including the driver's early `--build-id` and
Blood's later `--build-id=none`. Injected CPU, DQS, LTO, GC, build-ID,
opaque response and extra object overrides must fail.

Every compiled object must match both the producer's published path and
its SHA-256 at link time. Compare all five CRT paths and bytes, scripts,
libraries and symbol order. Blood also emits a one-byte Rosetta data marker;
require its exact output-relative path, no executable sections and only
`.data.__blood_rosetta` in the map. Only after verification, replace
temporary paths and path-dependent C cache keys with stable names, retaining
link order. [ELF inspection](toolchain/inspect.sh) checks the linker,
interpreter, PIE, RELRO, NOW, symbol table, absence of a build ID, RELR
and runtime search paths, and the sole dynamic dependency `libc.so.6`.
These are compiler and loader checks, not execution on an old CPU.

## SQLite and the ABI

`storage/build.sh` checks SHA3-256 on the [public-domain](https://sqlite.org/copyright.html)
[SQLite 3.55.0 amalgamation](https://sqlite.org/download.html) and
[sqlite3.c](https://sqlite.org/releaselog/3_55_0.html). The [Blood manifest](storage/probe/package.blood)
compiles that file and the [four C adapters](storage/probe/bridge.c) into
the executable. No `-lsqlite3`. The map must attribute SQLite and bridge
definitions to their respective compilations. The relocated program checks
`THREADSAFE=1`, `OMIT_LOAD_EXTENSION`, `DQS=0` (including a rejected
double-quoted unknown identifier) and reports the exact SQLite source ID.

- The adapters return nullable handles for two out-pointers, pass
  `SQLITE_TRANSIENT` on blob bind and copy a column into a bounded slice.
  [Blood](storage/probe/sqlite.blood) owns every connection, statement,
  backup, SQL string, transaction, timeout, result check and decision.
- The [bindings probe](storage/probe/bindings.blood) overwrites the producer
  before stepping, refuses a short destination and reads the owned copy after
  finalization. Cases include embedded zero and `0xff`, empty blob vs SQL
  NULL rebound over an integer, computed text after finalize and another
  allocation, bad SQL and bind index, signed 64-bit extremes and `2^53 + 1`.
  Require a committed `MAX−1 → MAX`, then zero changes on exhaustion and
  exact rows in all tables. Wall time is bracketed by the runner; contention
  uses monotonic elapsed time.
- [Relocation](storage/relocate.sh) imports an empty-root image containing
  the loader and libc from the checked glibc 2.39 host plus just `probe`.
  Run as an unprivileged UID with no capabilities, network or writable
  image. Refuse preexisting image or data directories. Separate launches
  test initialization, read-only inspection, backup, source removal,
  restore to an absent file, backup removal and independent inspection.
  Neither Docker nor the external test driver is part of the executable.

## What the crash test establishes

Every writer verifies `DELETE`, `FULL` (2) and a 150 ms busy timeout.
On initialization the syscall trace must show successful journal sync,
database sync, then journal removal. Readers require `OPEN_READONLY` and
`query_only=ON`, a refused update, and no creation on absent read.

The [driver](storage/trials.py) releases two live Blood processes only after
both report the same committed predecessor `(1, 7)`. Under `BEGIN IMMEDIATE`,
[Blood](storage/probe/transaction.blood) conditionally advances that exact
pair, appends history, updates a separate cursor and spills dirty pages to
the main file. The driver holds the winner at a pipe barrier and reaps the loser:

| Kill point | Required competing result | Required fresh reopen |
| --- | --- | --- |
| Before commit, changed main file and rollback journal with valid magic | `SQLITE_BUSY` after 150 ms to under 2 s | Only `(1, 7)`; original authority and cursor |
| After commit, before acknowledgment, journal gone | Acquires lock but stale compare changes zero rows | `(1, 7)` then `(2, winner)`; matching authority and cursor |

The first after-cut trial holds the lock until the other writer reports a
real `BUSY`. On any after-cut `BUSY`, release the contender after commit to
retry `BEGIN` up to three times with the original `(1, 7)` and the original
four-second driver deadline. Still require stale; never retry the before cut.

Each lane runs ten trials per cut. Require `SIGKILL` exit, a fresh writable
open for hot-journal recovery, `integrity_check`, all rows in order, rejection
of both stale epoch and wrong owner with separate zero-change responses,
then a successful advance from the current pair. Check all proposed rows,
roll back and require a fresh read-only check with unchanged file bytes.
The first trial of each cut also backs up and restores
that prefix through `sqlite3_backup_*`; require `DONE` and successful finish.
The driver never links SQLite or repairs state. These are same-volume
process deaths and stopped backups of a synthetic fixture. They do not
qualify power loss, host loss, live handoff or a production ledger.

## Measured cost and reproducibility

Baseline before the expanded recipe and recovery controls:
[run 53161122879](https://github.com/wharfie/wharfie/actions/runs/53161122879)
at [3677b640](https://github.com/wharfie/wharfie/commit/3677b640b1540fef675e5a2428cf0921f1acc258)
used `ubuntu-24.04` image `20261129.29.1` in both lanes, with
`libc6`/`libc6-dev` `2.39-0ubuntu8.12` and `libgcc-14-dev`/`libgcc-s1`
`14.2.0-4ubuntu2~24.04.1`. Measurements are wall seconds and peak KiB
from GNU `time` (builds include receipt verification; SQLite download is
outside the build timer).

| Step | [Cold 1](https://github.com/wharfie/wharfie/actions/runs/53161122879/job/164621687699) | [Cold 2](https://github.com/wharfie/wharfie/actions/runs/53161122879/job/164621687430) |
| --- | ---: | ---: |
| Fetch, verify and install Blood | 5.66 s / 62,944 | 4.77 s / 62,876 |
| Build smoke | 2.75 s / 127,156 | 2.18 s / 125,952 |
| Build SQLite host | 26.30 s / 250,740 | 17.29 s / 249,908 |
| 20 two-writer trials | 1.83 s | 1.79 s |

The three jobs consumed 103 runner-seconds (54 + 43 + 6), 79 s from
first start to last completion including scheduling. The
[comparison](https://github.com/wharfie/wharfie/actions/runs/53161122879/job/164622105907)
found **no binary variance** despite different build directories:

| ELF | Bytes | SHA-256 |
| --- | ---: | --- |
| Smoke | 139,656 | `483b17263fd22788e5140e9f2a70a7b13e3101d8f5ddae721a04f9c31100b6eb` |
| SQLite host | 1,634,224 | `8f0860d061eb560ea9a805e7081f7c2767e04a3a8838340780450fb673ff1e98` |

Download and compile times varied on independent hosted machines. The
measurements do not isolate network or CPU load. Both ELFs requested
symbols through `GLIBC_2.34`; the tested loader and libc were 2.39.
The hosted image and distro packages can roll forward. Repeat both lanes
and investigate any input or output difference on a new image, target,
compiler or SQLite build.

# Blood feasibility probes

Experimental Linux x64 builds for [#486](https://github.com/wharfie/wharfie/issues/486).
The compiler check stands alone so the process probe can use the same pin.

## Cold compiler check

On a fresh GitHub-hosted `ubuntu-24.04` x64 runner with `clang-18` and
`lld-18`, from the checkout root:

```sh
tools="$PWD/experiments/blood-runtime/toolchain"
root="$RUNNER_TEMP/blood"
bash "$tools/verify.sh" "$root"
```

This downloads the [Anomaly Blood 0.0.30 release](https://github.com/anomalyco/blood/releases/tag/v0.0.30)
and checks its Linux x86-64 archive against [the lock](toolchain/lock.sh)
before unpacking. The negative control uses the same bytes and a false
digest. The release bundles the bootstrap compiler and `std-store`; the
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

Target: `x86_64-unknown-linux-gnu`, explicit `-march=x86-64`, glibc 2.39
qualification floor, Clang and LLD 18.1.3. Use the pinned compiler's
[ELF link policy](https://github.com/anomalyco/blood/blob/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309/compiler/drive_core/link_policy.blood)
(`--gc-sections`, `--build-id=none`, `-z relro -z now`, as-needed
`-lm -ldl -lpthread`), with LTO and packed relative relocations off and
symbols retained for inspection. The [workflow](../../.github/workflows/blood-sqlite.yml)
builds twice on separate clean runners, runs the emitted ELF with an empty
environment, checks its exact output and compares SHA-256 digests. The logs
include versions, sizes, elapsed seconds and peak RSS. Any digest difference
fails comparison and needs investigation before accepting the pin.

The lock also records the [public-domain](https://sqlite.org/copyright.html)
upstream [SQLite amalgamation](https://sqlite.org/download.html) and its
[source ID and C digest](https://sqlite.org/releaselog/3_55_0.html).
The compiler smoke test has no SQLite dependency.

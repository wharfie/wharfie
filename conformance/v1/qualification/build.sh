#!/usr/bin/env bash
# Build from one immutable candidate. Only the cold files go to the coordinator.
set -euo pipefail
umask 077
export LC_ALL=C
[[ $# == 1 && $1 == /* && $1 == "$(realpath -m -- "$1")" && $1 != "$PWD/"* ]]
[[ $PWD == "$(git rev-parse --show-toplevel)" && ${CANDIDATE_SHA:?} =~ ^[0-9a-f]{40}$ ]]
test "$(uname -sm)" = 'Linux x86_64'
test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.39'

checkout() {
  local extra
  test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"
  git diff --quiet HEAD --
  # Include ignored inputs (e.g. a local Cargo config or a generated module).
  extra=$(git ls-files --others -- .cargo sdk/.cargo sdk/rust go.mod go.sum \
    engines/blood experiments/blood-runtime/toolchain conformance/v1)
  test -z "$extra"
}
checkout
test "$(git rev-parse HEAD:experiments/blood-runtime/toolchain)" = 50d839ea3d639a2d4cc62d30a8ed67c6770b911e
test "$(git rev-parse HEAD:conformance/v1/driver/witness.go)" = d40a61c5762f1a5b84d301d36921c40f91b62ce0

root=$1
work=$root/.work
blood=$work/blood
tools=$PWD/experiments/blood-runtime/toolchain
mkdir -m 700 -- "$root"
mkdir "$work" "$root/blood" "$root/handlers"
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/home" "$work/tmp"
clean=(env -i PATH="$PATH" LC_ALL=C HOME="$work/home" TMPDIR="$work/tmp"
  CANDIDATE_SHA="$CANDIDATE_SHA" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
  RUSTUP_TOOLCHAIN=1.100.1 RUSTUP_AUTO_INSTALL=0 CARGO_HOME="$work/cargo"
  GOTOOLCHAIN=local CGO_ENABLED=0 GOENV=off GOWORK=off GOPROXY=off GOCACHE="$work/go")
evidence=("${clean[@]}" python3 -I -B -S conformance/v1/qualification/build_evidence.py "$root")
"${clean[@]}" bash sdk/rust/resident/portable-locks.sh "$root/rust"
"${evidence[@]}" prepare > "$work/variants"
mapfile -t variants < "$work/variants"
test "${#variants[@]}" = 26

clock() {
  python3 -I -B -S -c 'import time; print(time.monotonic_ns())'
}

measure() {
  local step=$1 start end
  shift
  echo "Building $step ($pass)"
  start=$(clock)
  "$@"
  end=$(clock)
  printf '%s %s %d\n' "$pass" "$step" "$((end - start))" >> "$work/times"
}

build_handlers() {
  local variant flags
  for variant in "${variants[@]}"; do
    flags=()
    if [[ $variant != ordinary ]]; then
      flags=(-ldflags "-X main.variant=$variant")
    fi
    "${clean[@]}" go build -trimpath -buildvcs=false "${flags[@]}" \
      -o "$work/$pass/$variant" "$PWD/conformance/v1/driver/witness.go"
  done
}

check_blood_probe() {
  # Every unit has a package directory named probe. Only unit-probe
  # combines the offline entry, stage vectors and physical ledger overlay.
  local unit=$blood/unit-probe mode file
  for file in main.blood package.blood; do
    cmp "engines/blood/portable/probe/$file" "$unit/probe/$file"
  done
  cmp engines/blood/stage/probe/rows.blood "$unit/probe/rows.blood"
  for file in damage.blood physical.blood; do
    cmp "engines/blood/portable/probe-ledger/$file" "$unit/lib/$file"
  done
  grep -qF -- '-DSQLITE_ENABLE_DBPAGE_VTAB=1' "$unit/lib/package.blood"
  for mode in release test reader verifier; do
    unit=$blood/unit-$mode
    [[ ! -e $unit/probe/rows.blood && ! -e $unit/lib/damage.blood && ! -e $unit/lib/physical.blood ]]
  done
}

warm_blood() {
  # Repeat the five traced compiler calls against the original staged units.
  # The locked wrapper still checks the installation and disables object reuse.
  local mode entry
  for mode in release test reader verifier probe; do
    case $mode in
      release|test) entry=portable.main ;;
      *) entry=$mode.main ;;
    esac
    (
      cd "$blood/unit-$mode/probe"
      "${clean[@]}" bash "$tools/build.sh" "$blood" "$entry" "$work/repeat/$mode" --trace
    )
  done
}

retain() {
  [[ -f $1 && ! -L $1 && -s $1 && -x $1 ]]
  if [[ $pass == cold ]]; then
    install -m 700 -- "$1" "$root/$2"
  else
    cmp -- "$1" "$root/$2"
  fi
}

for pass in cold warm; do
  mkdir "$work/$pass"
  measure handlers build_handlers
  for variant in "${variants[@]}"; do
    retain "$work/$pass/$variant" "handlers/$variant"
  done
  (
    cd sdk/rust
    measure rustTest "${clean[@]}" CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_OPT_LEVEL=1 \
      CARGO_PROFILE_DEV_DEBUG_ASSERTIONS=true cargo build --locked -p wharfie-resident \
      --features portable-test --bin wharfie-portable --bin portable-reader \
      --bin portable-verifier --bin portable-probe --target-dir "$work/instrumented"
    measure rustRelease "${clean[@]}" cargo build --locked --release -p wharfie-resident \
      --features portable --bin wharfie-portable --target-dir "$work/release"
    measure fixture "${clean[@]}" cargo build --locked --package resident-apps \
      --bin fixture-steady-file --target-dir "$work/foreign-target"
  )
  retain "$work/instrumented/debug/wharfie-portable" rust/test
  retain "$work/release/release/wharfie-portable" rust/release
  for peer in reader verifier probe; do
    retain "$work/instrumented/debug/portable-$peer" "rust/$peer"
  done
  retain "$work/foreign-target/debug/fixture-steady-file" fixture-steady-file

  if [[ $pass == cold ]]; then
    measure blood "${clean[@]}" bash engines/blood/portable/build.sh "$blood"
    install -m 600 "$blood"/{runtime,loader}.lock "$root/blood/"
    outputs=$blood
  else
    outputs=$work/repeat
    mkdir "$outputs"
    measure blood warm_blood
  fi
  check_blood_probe
  for mode in test release reader verifier probe; do
    retain "$outputs/$mode" "blood/$mode"
  done
  env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$blood/home" bash "$tools/receipt.sh" "$blood" |
    cmp "$blood/verified" -
  sha256sum --strict --quiet --check "$root"/{rust,blood}/{runtime,loader}.lock
  checkout
done

# Blood's direct implementation shares some boundary names with its test build.
private='WHARFIE_TEST_CONTROL_FD|capture-before-cleanup|verify-only|withhold-exit|identity-rows|stored-link|stored-facts'
rust='guard-before-paths|guard-before-sweep|guard-acknowledged|mapper-before-command|mapper-spawned|mapper-pidfd'
rust+='|WHARFIE_TEST_STOP_LAUNCHER|drain-committed|fire-before-commit|takeover-observed|takeover-acquired'
rust+='|reporter-ready|stale-rejected|stale-head|stale-epoch|stale-session'
check_release() {
  grep -aqF WHARFIE_TEST_CONTROL_FD "$root/$1/test"
  if grep -aEq "$2" "$root/$1/release"; then
    echo "Instrumented marker in $1 release" >&2
    exit 1
  else
    test "$?" = 1
  fi
}
check_release blood "$private"
check_release rust "$private|$rust"
"${evidence[@]}" finish

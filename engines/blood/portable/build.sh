#!/usr/bin/env bash
# From a clean Linux candidate checkout. Assemble disjoint Blood packages
# from tracked source; never inherit files from an earlier build directory.
set -euo pipefail
export LC_ALL=C
root=${1:?fresh absolute destination}
[[ $root = /* && ! -e $root ]]
test "$(git rev-parse HEAD)" = "${CANDIDATE_SHA:?}"
src=engines/blood
tools="$PWD/experiments/blood-runtime/toolchain"
source "$tools/lock.sh"
git diff --quiet HEAD -- "$src" experiments/blood-runtime/toolchain
bash "$tools/install.sh" "$root"
(
  cd "$root"
  curl --fail --silent --show-error --location --proto '=https' --retry 3 \
    --max-time 120 "$sqlite_url" -o sqlite.zip
  bash "$tools/unpack.sh" sqlite
  openssl dgst -sha3-256 -r storage/sqlite3.c | grep -F "$sqlite_c_sha3 "
  grep -F "$sqlite_source_id" storage/sqlite3.h
)

lock() {
  local output=$1
  shift
  git ls-tree -rz --name-only HEAD -- "$@" |
    while IFS= read -r -d '' path; do
      test -f "$path" && test ! -L "$path" || exit 1
      sha256sum -- "$path"
    done > "$root/$output.lock"
  sha256sum --strict --quiet --check "$root/$output.lock"
  sha256sum "$root/$output.lock"
}
# These logical locks are identical in both modes. Neither has paths to
# built artifacts, the private judge, or the instrumented replacement files.
lock runtime "$src"/{codec,stage,roles,guard,ledger,transitions}/lib \
  "$src"/portable/{operator,operator-ledger,worker,release,workspace.blood} experiments/blood-runtime/toolchain/lock.sh
lock loader "$src"/{codec,stage,roles}/lib "$src"/portable/operator

extract() {
  mkdir -p "$2"
  git archive "HEAD:$src/$1" | tar -x -C "$2"
}

build() {
  local mode=$1 unit="$root/unit-$1" entry=portable.main
  mkdir "$unit"
  git archive HEAD:engines/blood/portable workspace.blood | tar -x -C "$unit"
  for package in codec stage guard roles; do
    extract "$package/lib" "$unit/$package"
  done
  extract ledger/lib "$unit/lib"
  extract transitions/lib "$unit/lib"
  cp "$root"/storage/sqlite3.{c,h} "$unit/lib/"
  local symbols=(sqlite3_open_v2 sqlite3_step)
  case $mode in
    test|release)
      extract portable/operator-ledger "$unit/lib"
      extract portable/operator "$unit/probe"
      extract portable/worker "$unit/probe"
      symbols+=(wf_db_bind_blob wf_guard_exec wf_roles_exec)
      ;;
    reader|verifier|probe)
      extract transitions/reader-stage "$unit/stage"
      extract transitions/reader "$unit/lib"
      extract "portable/$mode" "$unit/probe"
      entry="$mode.main"
      if [[ $mode == probe ]]; then
        extract portable/probe-ledger "$unit/lib"
        git show "HEAD:$src/stage/probe/rows.blood" > "$unit/probe/rows.blood"
        # Only this offline test executable can write a physical duplicate
        # of a row protected by two UNIQUE indexes. Keep the pin intact.
        sed -i 's/"-DSQLITE_DQS=0"/"-DSQLITE_DQS=0", "-DSQLITE_ENABLE_DBPAGE_VTAB=1"/' "$unit/lib/package.blood"
        grep -q 'SQLITE_ENABLE_DBPAGE_VTAB=1' "$unit/lib/package.blood"
      fi
      ;;
    *) exit 1 ;;
  esac
  case $mode in
    release)
      extract portable/release "$unit/probe"
      ;;
    test)
      extract guard/observe "$unit/guard"
      extract transitions/observe "$unit/lib"
      extract portable/observe "$unit/probe"
      ;;
  esac
  (
    cd "$unit/probe"
    bash "$tools/build.sh" "$root" "$entry" "$root/$mode" --trace
  )
  cmp "$root/storage/sqlite3.c" "$unit/lib/sqlite3.c"
  cmp "$root/storage/sqlite3.h" "$unit/lib/sqlite3.h"
  sha256sum "$root/$mode"
  readelf -d "$root/$mode" | grep NEEDED
  if grep -E -- '-lsqlite3|libsqlite3\.(a|so)' "$root/$mode.trace"/link.{args,map}; then exit 1; fi
  for symbol in "${symbols[@]}"; do
    grep -E "[[:space:]]$symbol\$" "$root/$mode.trace/link.map"
  done
}

build release
build test
build reader
build verifier
build probe
for mode in test release reader verifier; do
  test ! -e "$root/unit-$mode/lib/damage.blood"
  if grep -q 'SQLITE_ENABLE_DBPAGE_VTAB' "$root/unit-$mode/lib/package.blood"; then exit 1; fi
done
test ! -e "$root/unit-release/lib/armed.blood"
test ! -e "$root/unit-release/probe/channel.blood"
cmp "$src/guard/lib/direct.blood" "$root/unit-release/guard/direct.blood"
grep -aqF 'WHARFIE_TEST_CONTROL_FD' "$root/test"
if grep -aqE 'WHARFIE_TEST_CONTROL_FD|capture-before-cleanup|withhold-exit|verify-only|stored-facts' "$root/release"; then exit 1; fi
sha256sum --strict --quiet --check "$root"/{runtime,loader}.lock

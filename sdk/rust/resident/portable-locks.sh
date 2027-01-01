#!/usr/bin/env bash
# Source inputs for the Linux driver, from the root of a clean candidate.
# The witness and payload locks are measured separately by the driver.
set -euo pipefail
export LC_ALL=C
test "$(git rev-parse HEAD)" = "${CANDIDATE_SHA:?}"
dest=${1:?expected a fresh output directory}
mkdir -m 700 -- "$dest"

lock() {
  local file=$1
  shift
  git diff --quiet HEAD -- "$@"
  git ls-tree -rz --name-only HEAD -- "$@" |
    while IFS= read -r -d '' source; do
      test -f "$source" && test ! -L "$source" || exit 1
      sha256sum -- "$source"
    done > "$dest/$file"
  sha256sum --strict --quiet --check "$dest/$file"
  sha256sum "$dest/$file"
}

lock runtime.lock sdk/rust/{Cargo.toml,Cargo.lock,src,resident/Cargo.toml,resident/src}
lock loader.lock sdk/rust/resident/src/{bin/wharfie-portable.rs,portable.rs,portable/{stage,descriptor,codec}.rs,native/{program,guard,guard/portable}.rs}

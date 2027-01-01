#!/usr/bin/env bash
# Run in the staged package. Reuse the verified archive, not a PATH compiler.
set -euo pipefail
source "$(dirname "$(realpath "$0")")/lock.sh"
root=${1:?pass the installation directory}
entry=${2:?pass the qualified Blood entry}
out=${3:?pass the executable path}
exec env -i HOME="$root/home" PATH="$llvm:/usr/bin:/bin" LC_ALL=C \
  BLOOD_TOOLCHAIN=local BLOOD_CACHE_DIR="$root/cache" BLOOD_OBJ_CACHE=0 \
  BLOOD_CC="$llvm/clang" BLOOD_CPU="$cpu" BLOOD_LTO=off \
  BLOOD_KEEP_SYMS=1 BLOOD_NO_RELR=1 \
  "$root/bin/blood" build "$entry" --target "$target" -o "$out"

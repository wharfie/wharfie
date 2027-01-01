#!/usr/bin/env bash
# Run in the staged package. Reuse the verified archive, not a PATH compiler.
set -euo pipefail
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
root=${1:?pass the installation directory}
entry=${2:?pass the qualified Blood entry}
out=${3:?pass the executable path}
if ! env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$root/home" bash "$here/receipt.sh" "$root" |
    cmp -s "$root/verified" -; then
  echo 'Refusing an incomplete, changed or stale Blood installation' >&2
  exit 1
fi
cc=$llvm/clang
if [[ ${4:-} == --trace ]]; then
  # Only the evidence builds record argv and request an LLD map.
  mkdir "$out.trace"
  ln -s "$llvm" "$out.trace/llvm"
  install -m 755 "$here/trace-driver" "$out.trace/ld.lld"
  install -m 755 "$here/trace-driver" "$out.trace/clang"
  cc=$out.trace/clang
fi
exec env -i HOME="$root/home" PATH="$llvm:/usr/bin:/bin" LC_ALL=C \
  BLOOD_TOOLCHAIN=local BLOOD_CACHE_DIR="$root/cache" BLOOD_OBJ_CACHE=0 \
  BLOOD_CC="$cc" BLOOD_CPU="$cpu" BLOOD_LTO=off \
  BLOOD_KEEP_SYMS=1 BLOOD_NO_RELR=1 \
  "$root/bin/blood" build "$entry" --target "$target" -o "$out"

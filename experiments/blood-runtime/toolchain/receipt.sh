#!/usr/bin/env bash
# Emit a path-independent fingerprint. Never evaluate an installed receipt.
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
cd "$1"
test -x bin/blood
printf '%s  bin/blood\n%s  bin/std-store/sysroot.k2\n' "$compiler_sha256" "$sysroot_sha256" \
  | sha256sum --check --status -
sha256sum bin/blood bin/std-store/sysroot.k2
find bin/std-store -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | sed 's/  -$/  std-store/'
cd "$llvm"
sha256sum clang ld.lld
# These drivers delegate compilation to shared libraries. Resolve them in
# the clean environment used by both callers, never from the saved receipt.
libs=$(ldd "$llvm/clang" "$llvm/ld.lld" |
  awk '$1 ~ /^lib(LLVM|clang-cpp)/ && $2 == "=>" && $3 ~ /^\// {print $3}' | sort -u)
[[ $libs == */libLLVM.so* && $libs == */libclang-cpp.so* ]]
xargs -d '\n' sha256sum <<<"$libs"
cd "$here"
sha256sum lock.sh

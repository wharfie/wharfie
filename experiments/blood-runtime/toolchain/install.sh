#!/usr/bin/env bash
# Install in a new, private directory outside the checkout. No global shim.
set -euo pipefail
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
root=${1:?pass a new absolute installation directory}
[[ $root = /* && $(uname -sm) = 'Linux x86_64' ]]
[[ $(getconf GNU_LIBC_VERSION) = "glibc $glibc_floor" ]]
mkdir -m 700 "$root"
cd "$root"
mkdir home cache bin
echo "Blood $blood_version ($blood_commit), $target, -march=$cpu, $(getconf GNU_LIBC_VERSION)"
"$llvm/clang" --version | tee clang.version
"$llvm/ld.lld" --version | tee linker.version
grep -F "clang version $llvm_version" clang.version
grep -F "LLD $llvm_version" linker.version
sha256sum "$here/lock.sh" "$llvm/clang" "$llvm/ld.lld"

verify() {
  printf '%s  %s\n' "$1" blood.tar.gz | sha256sum --check -
}

curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 180 "$blood_url" -o blood.tar.gz
verify "$blood_sha256"
# Exercise the same check on the real archive with a deliberately wrong pin.
if verify "$(printf '%064d' 0)" >negative.log 2>&1; then
  echo 'Accepted a wrong compiler digest' >&2
  exit 1
fi
grep -Fx 'blood.tar.gz: FAILED' negative.log
echo "Bad digest rejected before extraction; verified SHA-256: $blood_sha256"
tar -xzf blood.tar.gz --no-same-owner -C bin
test -x bin/blood
test -s bin/std-store/sysroot.k2
sha256sum bin/blood bin/std-store/sysroot.k2
env -i PATH=/usr/bin:/bin HOME="$root/home" BLOOD_TOOLCHAIN=local \
  "$root/bin/blood" --version | tee blood.version
grep -F "$blood_version" blood.version

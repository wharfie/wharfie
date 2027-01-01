#!/usr/bin/env bash
# Install in a new, private directory outside the checkout. No global shim.
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
root=${1:?pass a new absolute installation directory}
[[ $root = /* && $(uname -sm) = 'Linux x86_64' ]]
[[ $(getconf GNU_LIBC_VERSION) = "glibc $glibc_floor" ]]
mkdir -m 700 "$root"
cd "$root"
mkdir home cache
echo "Blood $blood_version ($blood_commit), $target, -march=$cpu, $(getconf GNU_LIBC_VERSION)"
clean=(env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$root/home")
"${clean[@]}" "$llvm/clang" --version | tee clang.version
"${clean[@]}" "$llvm/ld.lld" --version | tee linker.version
grep -F "clang version $llvm_version" clang.version
grep -F "LLD $llvm_version" linker.version

curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 180 "$blood_url" -o blood.tar.gz
bash "$here/unpack.sh" blood
"${clean[@]}" bash "$here/receipt.sh" "$root" | tee receipt.tmp
"${clean[@]}" BLOOD_TOOLCHAIN=local \
  "$root/bin/blood" --version | tee blood.version
grep -F "$blood_version" blood.version
mv receipt.tmp verified

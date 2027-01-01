#!/usr/bin/env bash
set -euo pipefail
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
root=${1:?pass a new absolute installation directory}
export LC_ALL=C
/usr/bin/time -f 'install: %e s, peak %M KiB' bash "$here/install.sh" "$root"
cp -R "$here/smoke" "$root/smoke"
cd "$root/smoke"
reject() {
  if bash "$here/build.sh" "$root" smoke.main "$root/unexpected" 2>rejected; then
    echo "Unexpectedly built with $1" >&2
    exit 1
  fi
  grep -Fx 'Refusing an incomplete, changed or stale Blood installation' rejected
  test ! -e "$root/unexpected"
  echo "Rejected $1"
}
mv ../verified ../saved
reject 'missing receipt'
sed '/  lock\.sh$/s/^./X/' ../saved >../verified
reject 'stale lock'
mv ../saved ../verified
mv ../bin/std-store ../saved-store
reject 'missing store'
mv ../saved-store ../bin/std-store
mv ../bin/blood ../saved-compiler
cp /usr/bin/false ../bin/blood
reject 'different compiler'
mv ../saved-compiler ../bin/blood

/usr/bin/time -f 'cold build: %e s, peak %M KiB' \
  bash "$here/build.sh" "$root" smoke.main "$root/probe" --trace
cd "$root"
bash "$here/inspect.sh" probe
env -i ./probe >output
printf 'Wharfie Blood probe\n' | cmp - output
cat output
stat -c '%n: %s bytes' blood.tar.gz bin/blood probe
crt=$(realpath "$("$llvm/clang" -print-file-name=crtbeginS.o)")
gcc=$(dpkg-query -S "$crt" | cut -d: -f1)
# The Ubuntu driver loads much of the compiler from shared libraries.
ldd "$llvm/clang" "$llvm/ld.lld" |
  awk '$1 ~ /^lib(LLVM|clang-cpp)/ && $2 == "=>" {print $3}' | sort -u >llvm-libraries
test -s llvm-libraries
{
  cat verified
  xargs -d '\n' sha256sum <llvm-libraries
  dpkg-query -W -f='${binary:Package}=${Version}\n' libc6 libc6-dev libgcc-s1 "$gcc"
  sha256sum "$crt" /lib/x86_64-linux-gnu/libc.so.6 /lib64/ld-linux-x86-64.so.2
  sha256sum blood.tar.gz smoke/*.blood probe
} | tee digests

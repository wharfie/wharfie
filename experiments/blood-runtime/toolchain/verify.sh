#!/usr/bin/env bash
set -euo pipefail
here=$(dirname "$(realpath "$0")")
root=${1:?pass a new absolute installation directory}
export LC_ALL=C
/usr/bin/time -f 'install: %e s, peak %M KiB' bash "$here/install.sh" "$root"
cp -R "$here/smoke" "$root/smoke"
cd "$root/smoke"
sha256sum package.blood main.blood
/usr/bin/time -f 'cold build: %e s, peak %M KiB' \
  bash "$here/build.sh" "$root" smoke.main "$root/probe"
cd "$root"
readelf -h probe | grep 'Machine:.*X86-64'
readelf -p .comment probe
readelf -d probe | grep NEEDED
readelf --version-info probe | grep GLIBC_
env -i ./probe >output
printf 'Wharfie Blood probe\n' | cmp - output
cat output
stat -c '%n: %s bytes' blood.tar.gz bin/blood probe
sha256sum bin/blood bin/std-store/sysroot.k2 probe | tee digests

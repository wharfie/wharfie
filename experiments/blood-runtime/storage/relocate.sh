#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/../toolchain/lock.sh"
cd "${1:?pass a verified installation directory}"
[[ $(getconf GNU_LIBC_VERSION) = "glibc $glibc_floor" ]]

# Build a root filesystem from the runner's loader and glibc only. No base
# image, PATH tools, system SQLite or checkout. The only addition is the ELF.
mkdir -p image/lib64 image/lib/x86_64-linux-gnu data
cp -L /lib64/ld-linux-x86-64.so.2 image/lib64/
cp -L /lib/x86_64-linux-gnu/{libc,libm}.so.6 image/lib/x86_64-linux-gnu/
cp host image/probe
find image -type f -exec sha256sum {} +
image=$(tar -C image -cf - . | docker import -)
trap 'docker image rm "$image" >/dev/null' EXIT
run() {
  docker run --rm --pull=never --network=none --read-only --cap-drop=ALL \
    --user="$(id -u):$(id -g)" --security-opt=no-new-privileges \
    -v "$PWD/data:/data" -w /data "$image" /probe "$1"
}

start=$(date +%s%N)
run bindings | tee bindings.out
stop=$(date +%s%N)
grep -Fx "sqlite 3.55.0 $sqlite_source_id" bindings.out
read -r label wall mono < <(tail -n1 bindings.out)
[[ $label = clocks && $wall -ge $start && $wall -le $stop && $mono -gt 0 ]]
run init | tee settings.out
grep -Fx 'journal=delete synchronous=2 busy_ms=150' settings.out
run read >original
printf '1 1 1 7\n2 1 1 7\n3 1 1 7\n' | cmp - original
run backup
rm data/probe.db
run restore
rm data/backup.db
run restored | tee restored
cmp original restored
echo 'Offline relocation: bindings, clocks, init, read-only, backup and restore passed'

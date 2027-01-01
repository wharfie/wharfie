#!/usr/bin/env bash
# Fail on a changed driver recipe or on evidence inconsistent with it.
set -euo pipefail
export LC_ALL=C
source "$(dirname "$(realpath "$0")")/lock.sh"
exe=$1
trace=$exe.trace
for args in "$trace"/argv.*; do
  tr '\n' ' ' <"$args"
  echo
done
test -s "$trace/link.map"
link=$(grep -lFx -- '-Wl,--gc-sections' "$trace"/argv.*)
for flag in -Wl,--build-id=none -Wl,-z,relro,-z,now -lm -ldl -lpthread; do
  grep -Fx -- "$flag" "$link"
done
objects=0
for args in "$trace"/argv.*; do
  if grep -Fxq -- -c "$args"; then
    [[ $(grep '^-march=' "$args") == "-march=$cpu" ]]
    objects=$((objects + 1))
  fi
done
(( objects > 0 ))
echo "$objects compilations with -march=$cpu"

readelf -h "$exe" | grep 'Machine:.*X86-64'
readelf -p .comment "$exe" | grep -F "Linker: Ubuntu LLD $llvm_version"
readelf -lW "$exe" | grep GNU_RELRO
readelf -lW "$exe" | grep -F 'Requesting program interpreter: /lib64/ld-linux-x86-64.so.2'
readelf -SW "$exe" | grep -F '.symtab'
readelf -d "$exe" >"$trace/dynamic"
grep -F BIND_NOW "$trace/dynamic"
grep -F 'Flags: NOW PIE' "$trace/dynamic"
grep NEEDED "$trace/dynamic"
[[ $(awk '/NEEDED/ {print $NF}' "$trace/dynamic") == '[libc.so.6]' ]]
if grep -E 'RELR|RPATH|RUNPATH' "$trace/dynamic"; then exit 1; fi
readelf --version-info "$exe" | grep 'Name: GLIBC_'
nm --defined-only "$exe" >"$trace/symbols"
grep -E ' [Tt] main$' "$trace/symbols"

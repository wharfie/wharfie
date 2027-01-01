#!/usr/bin/env bash
# Fail on a changed driver recipe or on evidence inconsistent with it.
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/lock.sh"
exe=$1
trace=$exe.trace
link=$trace/link.args
grep -vE '\.o"?$' "$link"
test -s "$trace/link.map"
python3 -I "$here/recipe.py" "$exe" "$cpu"

readelf -h "$exe" | grep 'Machine:.*X86-64'
readelf -p .comment "$exe" | grep -F "Linker: Ubuntu LLD $llvm_version"
readelf -lW "$exe" | grep GNU_RELRO
readelf -lW "$exe" | grep -F 'Requesting program interpreter: /lib64/ld-linux-x86-64.so.2'
readelf -SW "$exe" | grep -F '.symtab'
readelf -n "$exe" >"$trace/notes"
if grep -F 'Build ID:' "$trace/notes"; then exit 1; fi
readelf -d "$exe" >"$trace/dynamic"
grep -F BIND_NOW "$trace/dynamic"
grep -F 'Flags: NOW PIE' "$trace/dynamic"
grep NEEDED "$trace/dynamic"
[[ $(awk '/NEEDED/ {print $NF}' "$trace/dynamic") == '[libc.so.6]' ]]
if grep -E 'RELR|RPATH|RUNPATH' "$trace/dynamic"; then exit 1; fi
readelf --version-info "$exe" | grep 'Name: GLIBC_'
nm --defined-only "$exe" >"$trace/symbols"
grep -E ' [Tt] main$' "$trace/symbols"

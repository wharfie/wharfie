#!/usr/bin/env bash
# Run from the repository root on a fresh Linux x64 runner.
set -euo pipefail
export LC_ALL=C
root=${1:?pass a fresh absolute path}
tools="$PWD/experiments/blood-runtime/toolchain"
source "$tools/lock.sh"
bash "$tools/install.sh" "$root"
mkdir -p "$root/ledger"/{codec,stage}
mkdir "$root/codec"
git archive HEAD:engines/blood/codec workspace.blood lib probe | tar -x -C "$root/codec"
git archive HEAD:engines/blood/codec/lib | tar -x -C "$root/ledger/codec"
git archive HEAD:engines/blood/stage/lib | tar -x -C "$root/ledger/stage"
git archive HEAD:engines/blood/ledger workspace.blood lib probe sentinel | tar -x -C "$root/ledger"

cd "$root"
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 120 "$sqlite_url" -o sqlite.zip
bash "$tools/unpack.sh" sqlite
mv storage/sqlite3.{c,h} ledger/lib/
openssl dgst -sha3-256 -r ledger/lib/sqlite3.c | grep -F "$sqlite_c_sha3 "
grep -F "$sqlite_source_id" ledger/lib/sqlite3.h
sha256sum ledger/lib/sqlite3.{c,h} >amalgamation
cd ledger/probe
bash "$tools/build.sh" "$root" admission.main "$root/engine" --trace
cd ../sentinel
bash "$tools/build.sh" "$root" sentinel.main "$root/handler"
cd "$root/codec/probe"
bash "$tools/build.sh" "$root" probe.main "$root/vectors"
cd "$root"
sha256sum --check amalgamation
sha256sum engine handler vectors
readelf -d engine | grep NEEDED
if grep -E -- '-lsqlite3|libsqlite3\.(a|so)' engine.trace/link.{args,map}; then exit 1; fi
for symbol in sqlite3_open_v2 sqlite3_step sqlite3_serialize wf_db_open wf_dir_open; do
  grep -E "[[:space:]]$symbol\$" engine.trace/link.map
done

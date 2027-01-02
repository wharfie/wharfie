#!/usr/bin/env bash
# From repository root; one isolated package, no runtime source generation.
set -euo pipefail
export LC_ALL=C
root=${1:?pass a fresh absolute path}
tools="$PWD/experiments/blood-runtime/toolchain"
source_root="$PWD"
source "$tools/lock.sh"
bash "$tools/install.sh" "$root"
unit="$root/ledger"
for package in codec stage guard; do
  mkdir -p "$unit/$package"
  git archive "HEAD:engines/blood/$package/lib" | tar -x -C "$unit/$package"
done
git archive HEAD:engines/blood/ledger lib | tar -x -C "$unit"
git archive HEAD:engines/blood/transitions workspace.blood lib probe | tar -x -C "$unit"
cd "$root"
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 120 "$sqlite_url" -o sqlite.zip
bash "$tools/unpack.sh" sqlite
mv storage/sqlite3.{c,h} ledger/lib/
openssl dgst -sha3-256 -r ledger/lib/sqlite3.c | grep -F "$sqlite_c_sha3 "
grep -F "$sqlite_source_id" ledger/lib/sqlite3.h
sha256sum ledger/lib/sqlite3.{c,h} >amalgamation
cd "$unit/probe"
bash "$tools/build.sh" "$root" controls.main "$root/engine" --trace
cd "$root"
sha256sum --check amalgamation
sha256sum engine
readelf -d engine | grep NEEDED
if grep -E -- '-lsqlite3|libsqlite3\.(a|so)' engine.trace/link.{args,map}; then exit 1; fi
for symbol in sqlite3_open_v2 sqlite3_step sqlite3_serialize wf_db_bind_blob wf_guard_exec; do
  grep -E "[[:space:]]$symbol\$" engine.trace/link.map
done

# Only the isolated verifier/reader includes these two additions.
cp -R "$unit" "$root/offline"
rm "$root/offline/probe/permission.blood"
cd "$source_root"
git archive HEAD:engines/blood/transitions/reader-stage | tar -x -C "$root/offline/stage"
git archive HEAD:engines/blood/transitions/reader | tar -x -C "$root/offline/lib"
git archive HEAD:engines/blood/transitions/offline | tar -x -C "$root/offline/probe"
cd "$root/offline/probe"
bash "$tools/build.sh" "$root" controls.main "$root/reader"
sha256sum "$root/reader"

# Exercise the separate armed build without adding controls to the plain one.
cd "$source_root"
cp -R "$unit" "$root/armed"
git archive HEAD:engines/blood/guard/observe | tar -x -C "$root/armed/guard"
git archive HEAD:engines/blood/transitions/observe | tar -x -C "$root/armed/lib"
git archive HEAD:engines/blood/transitions/armed | tar -x -C "$root/armed/probe"
cd "$root/armed/probe"
bash "$tools/build.sh" "$root" controls.main "$root/observer"
sha256sum "$root/observer"

# Separate dispatch-disabled probe for cross-profile recovery controls.
# Start from the original #526 workspace, with no execution overlay.
cd "$source_root"
mkdir "$root/standalone"
git archive HEAD:engines/blood/ledger workspace.blood lib probe sentinel | tar -x -C "$root/standalone"
cp -R "$unit"/{codec,stage} "$root/standalone/"
cp "$unit"/lib/sqlite3.{c,h} "$root/standalone/lib/"
cd "$root/standalone/probe"
bash "$tools/build.sh" "$root" admission.main "$root/admission"
sha256sum "$root/admission"

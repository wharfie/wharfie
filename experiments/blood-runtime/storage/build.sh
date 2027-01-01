#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/../toolchain/lock.sh"
root=${1:?pass a verified installation directory}
cd "$root"
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 120 "$sqlite_url" -o sqlite.zip
bash "$here/../toolchain/unpack.sh" sqlite
cd storage
cp "$here"/probe/*.{blood,c} .
openssl dgst -sha3-256 -r sqlite3.c | grep -F "$sqlite_c_sha3 "
grep -F "$sqlite_source_id" sqlite3.h
sha256sum sqlite3.c sqlite3.h >../amalgamation
# Even the smoke build's private cache and home are absent from this build.
mv "$root/cache" "$root/smoke-cache"
mv "$root/home" "$root/smoke-home"
mkdir "$root/cache" "$root/home"
/usr/bin/time -f 'storage build: %e s, peak %M KiB' \
  bash "$here/../toolchain/build.sh" "$root" storage.main "$root/host" --trace
sha256sum --check ../amalgamation
cd "$root"
stat -c '%n: %s bytes' host
cmp "$here/probe/bridge.c" storage/bridge.c
bash "$here/../toolchain/inspect.sh" host
sha256sum sqlite.zip storage/*.{blood,c,h} host.trace/recipe host | tee -a digests
if grep -E -- '-lsqlite3|libsqlite3\.(a|so)' host.trace/link.{args,map}; then exit 1; fi
for name in sqlite3_open_v2 sqlite3_step sqlite3_backup_step probe_{open,prepare,bind,copy}; do
  grep -E " [Tt] $name\$" host.trace/symbols
  grep -E "[[:space:]]$name\$" host.trace/link.map
done

# Corroborate the PRAGMA readbacks with a real Linux commit. The database
# must be synced after its rollback journal and before journal deletion.
mkdir sync
cd sync
strace -f -qq -yy -e trace=fsync,fdatasync,unlink,unlinkat -o calls ../host init
cat calls
awk '
  /sync\(.*probe\.db-journal>.*= 0$/ { journal = NR }
  /sync\(.*probe\.db>.*= 0$/ { db = NR }
  /unlink.*probe\.db-journal.*= 0$/ { removed = NR }
  END { exit !(journal && journal < db && db < removed) }
' calls

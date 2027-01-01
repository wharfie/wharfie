#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
source "$here/../toolchain/lock.sh"
root=${1:?pass a verified installation directory}
mkdir "$root/storage"
cp "$here"/probe/* "$root/storage/"
cd "$root/storage"

sha3() {
  local actual
  actual=$(openssl dgst -sha3-256 -r "$1" | cut -d' ' -f1)
  echo "SHA3-256 $actual $1"
  [[ $actual = "$2" ]]
}

curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  --max-time 120 "$sqlite_url" -o ../sqlite.zip
sha3 ../sqlite.zip "$sqlite_zip_sha3"
unzip -p ../sqlite.zip '*/sqlite3.c' >sqlite3.c
unzip -p ../sqlite.zip '*/sqlite3.h' >sqlite3.h
sha3 sqlite3.c "$sqlite_c_sha3"
grep -F "$sqlite_source_id" sqlite3.h
# Even the smoke build's private cache and home are absent from this build.
mv "$root/cache" "$root/smoke-cache"
mv "$root/home" "$root/smoke-home"
mkdir "$root/cache" "$root/home"
/usr/bin/time -f 'storage build: %e s, peak %M KiB' \
  bash "$here/../toolchain/build.sh" "$root" storage.main "$root/host" --trace
cd "$root"
stat -c '%n: %s bytes' host
sha256sum sqlite.zip storage/*.{blood,c,h} host | tee -a digests
bash "$here/../toolchain/inspect.sh" host
if grep -E -- '-lsqlite3|libsqlite3\.(a|so)' host.trace/link.{args,map}; then exit 1; fi
for src in sqlite3.c bridge.c; do
  grep -Fxq -- "$root/storage/$src" host.trace/argv.*
done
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

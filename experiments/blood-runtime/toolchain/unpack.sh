#!/usr/bin/env bash
# Both downloads take this path. No extraction destination until the pin matches.
set -euo pipefail
export LC_ALL=C
source "$(dirname "$(realpath "$0")")/lock.sh"
case $1 in
  blood)  archive=blood.tar.gz pin=$blood_sha256 dest=bin hash=(sha256sum) ;;
  sqlite) archive=sqlite.zip pin=$sqlite_zip_sha3 dest=storage hash=(openssl dgst -sha3-256 -r) ;;
  *) exit 2 ;;
esac

unpack() {
  local actual
  actual=$("${hash[@]}" "$1") || return 1
  if [[ ${actual%% *} != "$pin" ]]; then
    echo "Digest mismatch: $1" >&2
    return 1
  fi
  mkdir "$dest" || return 1
  if [[ $dest == bin ]]; then
    tar -xzf "$1" --no-same-owner -C "$dest"
  else
    unzip -j "$1" '*/sqlite3.c' '*/sqlite3.h' -d "$dest"
  fi
}

# Append junk to a real copy; an unpacker alone might happily accept it.
cp "$archive" "$archive.bad"
printf X >>"$archive.bad"
if unpack "$archive.bad" >"$archive.log" 2>&1; then exit 1; fi
grep -Fx "Digest mismatch: $archive.bad" "$archive.log"
[[ ! -e $dest && ! -L $dest ]]
rm "$archive.bad"
echo "Rejected corrupt $archive before extraction"
unpack "$archive"
echo "Verified $archive: $pin"

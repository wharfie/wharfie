#!/usr/bin/env bash
# Build both example programs outside the checkout, from the commit and the sources it locks:
#   bash sdk/blood/example/build.sh /absolute/new/directory
set -euo pipefail
root=${1:?pass a new absolute directory}
cd "$(dirname "$(realpath "$0")")/../../.."
tools=$PWD/experiments/blood-runtime/toolchain
while read -r tree path; do
  if [[ $(git rev-parse "HEAD:$path") != "$tree" ]]; then
    echo "$path differs from sources.lock" >&2
    exit 1
  fi
done <sdk/blood/example/sources.lock

bash "$tools/install.sh" "$root"
mkdir -p "$root/example/wharfie"
git archive HEAD:sdk/blood/example | tar -x -C "$root/example"
git archive HEAD:sdk/blood/wharfie | tar -x -C "$root/example/wharfie"
for program in compiler handler; do
  cd "$root/example/$program"
  bash "$tools/build.sh" "$root" "$program.main" "$root/$program"
  chmod 0500 "$root/$program"
done
cd "$root"
sha256sum compiler handler | tee digests

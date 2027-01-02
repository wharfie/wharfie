#!/usr/bin/env bash
# Build the example, its test programs and the guide's handler outside the checkout, from the
# commit and the sources it locks:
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
mkdir -p "$root/example/wharfie" "$root/guide/wharfie" "$root/guide/handler"
git archive HEAD:sdk/blood/example | tar -x -C "$root/example"
git archive HEAD:sdk/blood/wharfie | tar -x -C "$root/example/wharfie"
git archive HEAD:sdk/blood/wharfie | tar -x -C "$root/guide/wharfie"
# The guide's Blood blocks are these three files, in order.
git show HEAD:sdk/blood/README.md | (
  cd "$root/guide"
  awk -v names='workspace.blood handler/package.blood handler/main.blood' '
    BEGIN { split(names, file, " ") }
    /^```/ { on = ($0 == "```blood"); n += on; next }
    on { print > (file[n]) }
  '
)
while read -r program package; do
  cd "$root/$package"
  bash "$tools/build.sh" "$root" "${package#*/}.main" "$root/$program" </dev/null
  chmod 0500 "$root/$program"
done <<'PROGRAMS'
compiler example/compiler
handler example/handler
misuse example/misuse
greeter guide/handler
PROGRAMS
cd "$root"
sha256sum compiler handler | tee digests

#!/usr/bin/env bash
# Exercise an actual unit on a disposable GitHub-hosted Linux runner.
set -euo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ "$(uname -s)" == Linux && "$(id -u)" -gt 0 ]]
v1="$(realpath "$1")"
v2="$(realpath "$2")"
app="$v1"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
sudo -n loginctl enable-linger "$(id -un)"
sudo -n systemctl start "user@$(id -u).service"
root="$(mktemp -d)"
export WHARFIE_DATA_ROOT="$root"
unit="wharfie-${root##*/}.service"
cleanup() {
  systemctl --user stop "$unit" || true
  rm -f "$XDG_RUNTIME_DIR/systemd/user/$unit"
  systemctl --user daemon-reload
  rm -rf "$root"
}
trap cleanup EXIT
install_unit() {
  local units="$XDG_RUNTIME_DIR/systemd/user"
  mkdir -p "$units"
  "$app" wharfie service unit > "$units/$unit.new"
  mv "$units/$unit.new" "$units/$unit"
  systemctl --user daemon-reload
}
install_unit
"$app" wharfie start --name human --workflow approval --input null
systemctl --user start "$unit"
await_worker() {
  for ((i=0; i<120; i++)); do
    if "$app" wharfie doctor --require-worker | jq -e --argjson epoch "$1" --argjson signals "$2" \
      '.healthy and .recorded.managedWorkerActive and .recorded.epoch == $epoch and .work.signals == $signals' >/dev/null; then
      return
    fi
    sleep 0.25
  done
  systemctl --user status "$unit"
  return 1
}
await_worker 1 1
systemctl --user kill --signal=SIGKILL --kill-whom=main "$unit"
await_worker 2 1
"$app" wharfie signal --name human --signal approve --delivery-id once --payload true
"$app" wharfie output --name human | jq -e '.status == "COMPLETED" and .output == true'

run_fixed() {
  local name="$1" expected="$2"
  "$app" wharfie start --name "$name" --workflow fixed --input null
  for ((i=0; i<120; i++)); do
    if "$app" wharfie output --name "$name" | jq -e --argjson expected "$expected" \
      '.status == "COMPLETED" and .completedActivities == 1 and .output == $expected' >/dev/null; then
      return
    fi
    sleep 0.25
  done
  "$app" wharfie inspect --name "$name"
  return 1
}

handoff() {
  local next="$1" version="$2" epoch="$3" paused from
  paused="$("$app" wharfie admission pause --if-version "$version")"
  from="$(jq -er '.pausedRevisionId' <<< "$paused")"
  systemctl --user stop "$unit"
  "$app" wharfie admission status | jq -e '.quiescence.readyForHandoff'
  "$next" wharfie admission handoff --from-revision "$from" --if-version "$((version+1))"
  if "$app" wharfie start --name stale --workflow fixed --input null; then
    echo "previous revision accepted work after handoff" >&2
    return 1
  fi
  app="$next"
  install_unit
  systemctl --user start "$unit"
  await_worker "$epoch" 0
}

run_fixed before '["fixed",false,null]'
before="$("$app" wharfie inspect --name before)"
handoff "$v2" 0 4
run_fixed upgraded '{"release":"v2","echo":["fixed",false,null]}'
upgraded="$("$app" wharfie inspect --name upgraded)"
handoff "$v1" 2 6
run_fixed rollback '["fixed",false,null]'
[[ "$("$app" wharfie inspect --name before)" == "$before" ]]
[[ "$("$app" wharfie inspect --name upgraded)" == "$upgraded" ]]
"$app" wharfie admission status | jq -e '.handoffCount == 2 and .version == 4'
systemctl --user stop "$unit"
"$app" wharfie worker-status | jq -e '.epoch == 6 and .status == "IDLE"'

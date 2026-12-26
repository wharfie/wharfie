#!/usr/bin/env bash
# Exercise an actual unit on a disposable GitHub-hosted Linux runner.
set -euo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ "$(uname -s)" == Linux && "$(id -u)" -gt 0 ]]
app="$(realpath "$1")"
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
mkdir -p "$XDG_RUNTIME_DIR/systemd/user"
"$app" wharfie service unit > "$XDG_RUNTIME_DIR/systemd/user/$unit"
systemctl --user daemon-reload
"$app" wharfie start --name human --workflow approval --input null
systemctl --user start "$unit"
await_worker() {
  for ((i=0; i<120; i++)); do
    if "$app" wharfie worker-status | jq -e --argjson epoch "$1" \
      '.epoch == $epoch and .status == "RUNNING" and .signals == 1' >/dev/null; then
      return
    fi
    sleep 0.25
  done
  systemctl --user status "$unit"
  return 1
}
await_worker 1
systemctl --user kill --signal=SIGKILL --kill-whom=main "$unit"
await_worker 2
"$app" wharfie signal --name human --signal approve --delivery-id once --payload true
"$app" wharfie output --name human | jq -e '.status == "COMPLETED" and .output == true'
systemctl --user stop "$unit"
"$app" wharfie worker-status | jq -e '.epoch == 2 and .status == "IDLE"'

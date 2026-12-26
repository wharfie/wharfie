#!/usr/bin/env bash
# Exercise the generated service on a disposable GitHub-hosted runner.
set -euo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ "$(id -u)" -gt 0 ]]
v1="$(realpath "$1")"
v2="$(realpath "$2")"
app="$v1"
root="$(mktemp -d)"
export WHARFIE_DATA_ROOT="$root"
case "$(uname -s)" in
  Linux)
    export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    sudo -n loginctl enable-linger "$(id -un)"
    sudo -n systemctl start "user@$(id -u).service"
    unit="wharfie-${root##*/}.service"
    units="$XDG_RUNTIME_DIR/systemd/user"
    start_service() {
      mkdir -p "$units"
      "$app" wharfie service unit > "$units/$unit.new"
      mv "$units/$unit.new" "$units/$unit"
      systemctl --user daemon-reload
      systemctl --user start "$unit"
    }
    kill_service() { systemctl --user kill --signal=SIGKILL --kill-whom=main "$unit"; }
    stop_service() { systemctl --user stop "$unit"; }
    cleanup() {
      stop_service || true
      rm -f "$units/$unit" "$units/$unit.new"
      systemctl --user daemon-reload
      rm -rf "$root"
    }
    ;;
  Darwin)
    domain="gui/$(id -u)"
    if ! launchctl print "$domain" >/dev/null 2>&1; then
      domain="user/$(id -u)"
    fi
    job="$root/io.wharfie.typed-workflows.plist"
    target="$domain/io.wharfie.typed-workflows"
    if launchctl print "$target" >/dev/null 2>&1; then
      echo "refusing to replace an existing job" >&2
      exit 1
    fi
    loaded=false
    start_service() {
      "$app" wharfie service launch-agent > "$job"
      plutil -lint "$job"
      launchctl bootstrap "$domain" "$job"
      loaded=true
    }
    kill_service() { launchctl kill SIGKILL "$target"; }
    stop_service() {
      launchctl bootout "$domain" "$job"
      loaded=false
      # bootout can return before the worker finishes draining.
      for ((i=0; i<120; i++)); do
        if "$app" wharfie worker-status | jq -e '.status == "IDLE"' >/dev/null &&
           ! launchctl print "$target" >/dev/null 2>&1; then
          return
        fi
        sleep 0.25
      done
      return 1
    }
    cleanup() {
      if [[ "$loaded" == true ]]; then
        launchctl bootout "$domain" "$job" || true
      fi
      rm -rf "$root"
    }
    ;;
  *) exit 1 ;;
esac
trap cleanup EXIT
"$app" wharfie start --name human --workflow approval --input null
start_service
await_worker() {
  for ((i=0; i<120; i++)); do
    if "$app" wharfie doctor --require-worker | jq -e --argjson epoch "$1" --argjson signals "$2" \
      '.healthy and .recorded.managedWorkerActive and .recorded.epoch == $epoch and .work.signals == $signals' >/dev/null; then
      return
    fi
    sleep 0.25
  done
  "$app" wharfie doctor --require-worker
  return 1
}
await_worker 1 1
kill_service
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
  stop_service
  "$app" wharfie admission status | jq -e '.quiescence.readyForHandoff'
  "$next" wharfie admission handoff --from-revision "$from" --if-version "$((version+1))"
  if "$app" wharfie start --name stale --workflow fixed --input null; then
    echo "previous revision accepted work after handoff" >&2
    return 1
  fi
  app="$next"
  start_service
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
stop_service
"$app" wharfie worker-status | jq -e '.epoch == 6 and .status == "IDLE"'

# The guide's second build opts in to one workflow per verified GUI login.
app="$(realpath "$3")"
if [[ "$(uname -s)" == Linux ]]; then
  if timeout 20 "$app" wharfie worker 2>"$root/refusal"; then
    echo "accepted a login trigger on Linux" >&2
    exit 1
  fi
  grep -q 'runAtLogin requires a macOS GUI user session' "$root/refusal"
  [[ ! -e "$root/rust-demo/app-count-words.sqlite3" ]]
elif [[ "$domain" == gui/* ]]; then
  job="$root/io.wharfie.count-words.plist"
  target="$domain/io.wharfie.count-words"
  if launchctl print "$target" >/dev/null 2>&1; then
    echo "refusing to replace an existing job" >&2
    exit 1
  fi
  start_service
  await_worker 1 0
  name=''
  for ((i=0; i<120; i++)); do
    if name="$("$app" wharfie trigger-status | jq -er '.schedules[0].latest | select(.loginMode == "only") | .name')" &&
       "$app" wharfie output --name "$name" | jq -e '.output == 2' >/dev/null; then
      break
    fi
    sleep 0.25
  done
  "$app" wharfie output --name "$name" | jq -e '.output == 2'
  kill_service
  await_worker 2 0
  stop_service
  "$app" wharfie list | jq -e --arg name "$name" '[.items[].name] == [$name]'
else
  echo 'No GUI domain; verified launchd service lifecycle only.'
fi

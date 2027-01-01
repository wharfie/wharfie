#!/bin/bash
# Pinned administrative channel only. Serialize even a late SSH process
# against retirement. Neither a retry nor a reboot may reopen a sealed mode.
set -euo pipefail
umask 077
cd /root/wharfie-pilot
exec 9>transition.lock
flock -x 9
test -s qualifications.json
mode=$2
[[ "$mode" = cold || "$mode" = seeded ]]
name=$mode
root=/srv/wharfie/forge-$mode
tools=/opt/wharfie/forge/experiments/builders
unit=wharfie-builder-$mode.service
key=/etc/ssh/wharfie/builder-$mode
deadline=$(cat deadline)
worker() {
    (cd /srv/wharfie && runuser -u builder -- env -i HOME=/home/builder PATH=/usr/bin:/bin \
        /usr/bin/python3 -E -s -B "$@")
}
profile() {
    runuser -u builder -- head -c 8193 "$root/profile.json"
}
ledger() {
    local identity
    identity=$(stat -c '[%d,%i]' "$root/jobs.sqlite")
    printf '%s' "$identity" | sha256sum | cut -d' ' -f1
}

case "$1" in
    seal)
        touch "$mode.sealed"
        if [[ ! -e "$root" && ! -L "$root" ]]; then
            # Only possible before publication. Never treat a missing
            # previously published ledger as an empty ledger.
            test ! -e "$mode.published"
            test ! -e "$key"
            echo null
        else
            profile
        fi
        exit 0
        ;;
    stop)
        test -f "$mode.sealed"
        worker "$tools/host/register.py" drained --root "$root" >/dev/null
        systemctl --quiet disable --now "$unit"
        test "$(systemctl show --property=ActiveState --value "$unit")" = inactive
        # Keep the forced exchange command for original-ID control.
        touch "$mode.stopped"
        exit 0
        ;;
    prepare|start) ;;
    *) exit 1 ;;
esac
test ! -e "$mode.sealed"
test ! -e "$mode.stopped"
test "$deadline" -gt "$(date +%s)"
options=()
if [[ "$mode" = seeded ]]; then
    test -f cold.sealed
    test -f cold.stopped
    test "$(systemctl show --property=ActiveState --value wharfie-builder-cold.service)" = inactive
    worker "$tools/host/register.py" drained --root /srv/wharfie/forge-cold >/dev/null
    seed=$(python3 -I -c 'import json; print(json.load(open("qualified.json"))["seed"])')
    options=(--after /srv/wharfie/forge-cold --seed "$seed")
else
    test ! -e seeded.published
    test ! -e /srv/wharfie/forge-seeded
fi
if [[ "$1" = prepare ]]; then
    test ! -L "$root"
    if [[ ! -e "$root" ]]; then
        test ! -e "$mode.published"
        test ! -e "$key"
        # Unpublished staging cannot be reached by any unit or controller.
        stage=$(runuser -u builder -- mktemp -d /srv/wharfie/.init-XXXXXXXX)
        image=$(python3 -I -c 'import json; print(json.load(open("qualified.json"))["image"])')
        worker "$tools/host/register.py" init "$name" --root "$stage/service" \
            --host "$(cat address)" --host-key /etc/ssh/ssh_host_ed25519_key.pub \
            --fingerprint "$(cat fingerprint)" --image "$image" "${options[@]}" \
            --marginal /opt/wharfie/approved-mi --user builder --slots 2 \
            --max-seconds 180 --max-bytes 1048576 --micros-per-second "$(cat rate)" \
            --admit-until "$deadline" >/dev/null
        worker "$tools/host/register.py" export "$name" --root "$stage/service" \
            --output "$stage/service/profile.json" >/dev/null
        runuser -u builder -- mkdir -m 0700 "$stage/service/timing"
        runuser -u builder -- install -m 0600 /dev/null "$stage/service/ingress"
        runuser -u builder -- mv -T "$stage/service" "$root"
        runuser -u builder -- rmdir "$stage"
    fi
    if [[ ! -e "$mode.published" ]]; then
        ledger > "$mode.tmp"
        mv -T "$mode.tmp" "$mode.published"
    fi
    test "$(cat "$mode.published")" = "$(ledger)"
    profile
    exit 0
fi

test -f "$mode.published"
test -s "$root/jobs.sqlite"
pin=$(ledger)
test "$(cat "$mode.published")" = "$pin"
systemctl --quiet enable --now "wharfie-drain-$mode.timer"
systemctl --quiet enable --now "$unit"
for ((i=0; i<90; ++i)); do
    if worker "$tools/supervisor.py" "$root" status | grep -q '"state":"accepting"'; then
        printf 'restrict,command="/usr/bin/python3 -E -s -B /opt/wharfie/ingress.py %s %s" %s\n' \
            "$root" "$pin" "$(cat "$mode.pub")" > "$key.tmp"
        chmod 0644 "$key.tmp"
        mv -T "$key.tmp" "$key"
        exit 0
    fi
    sleep 1
done
exit 1

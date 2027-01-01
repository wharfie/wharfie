#!/bin/bash
# One-shot installation on a new Ubuntu 24.04 machine, over pinned admin SSH.
set -euo pipefail
umask 022
cd /root/wharfie-pilot
test "$(uname -m)" = x86_64
test "$(id -u)" = 0
name=$(cat name)
[[ "$name" =~ ^mi-[a-f0-9]{24}$ ]]
kit=/opt/wharfie/forge
tools=$kit/experiments/builders
state=/srv/wharfie/forge
pair=/opt/wharfie/approved-mi
test ! -e "$kit"
test ! -e "$state"
sha256sum --strict --check inputs.sha256
deadline=$(cat deadline)
[[ "$deadline" =~ ^[1-9][0-9]{9}$ ]]
test "$deadline" -gt "$(date +%s)"
install -d "$kit" "$pair"
tar --strip-components=1 --no-same-owner -xzf kit.tar.gz -C "$kit"
test "$(sha256sum "$kit/SHA256SUMS" | cut -d' ' -f1)" = "$(cat kit.digest)"
(cd "$kit" && sha256sum --strict --check SHA256SUMS)
python3 -I -B "$tools/host/bundle.py" --verify "$kit"
install -m 0444 Cargo.toml Cargo.lock "$pair"
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get -o DPkg::Lock::Timeout=180 install -y --no-install-recommends docker.io docker-buildx
systemctl enable --now docker
useradd --system --user-group --create-home --shell /bin/sh --groups docker builder
install -d -m 0700 -o builder -g builder /srv/wharfie

worker() {
    (cd /srv/wharfie && runuser -u builder -- env -i HOME=/home/builder PATH=/usr/bin:/bin \
        /usr/bin/python3 -E -s -B "$@")
}
worker "$tools/host/prepare.py" build --seeded --kit-pins --marginal "$pair" > qualified.json
field() {
    python3 -I -c 'import json,sys; print(json.load(open("qualified.json"))[sys.argv[1]])' "$1"
}
# No project token or administrator key is available to the exchange account.
install -d -m 0755 /etc/ssh/wharfie
keys=/etc/ssh/wharfie/builder
if [[ -f paired.sh ]]; then
    # No service, keys or admissions during paired bootstrap. A separate,
    # journaled operator step will bring up each placement in turn.
    test -f "$tools/host/timing.py"
    worker "$tools/host/prepare.py" qualify --image "$(field image)" --marginal "$pair" > cold.json
    install -m 0444 worker_export.py /opt/wharfie/worker_export.py
    keys="$keys-cold $keys-seeded"
else
    worker "$tools/host/register.py" init "$name" --root "$state" --host "$(cat address)" \
        --host-key /etc/ssh/ssh_host_ed25519_key.pub --fingerprint "$(cat fingerprint)" \
        --image "$(field image)" --seed "$(field seed)" --marginal "$pair" \
        --user builder --slots 2 --max-seconds 180 --max-bytes 1048576 \
        --micros-per-second "$(cat rate)" --admit-until "$deadline"
    worker "$tools/host/register.py" export "$name" --root "$state" --output /srv/wharfie/profile.json
    printf 'restrict,command="/usr/bin/python3 -E -s -B %s/supervisor.py %s exchange" %s\n' \
        "$tools" "$state" "$(cat controller.pub)" > "$keys"
fi
cat > /etc/ssh/sshd_config.d/01-wharfie.conf <<EOF
PasswordAuthentication no
PermitRootLogin prohibit-password
Match User builder
    AuthenticationMethods publickey
    AuthorizedKeysFile $keys
    DisableForwarding yes
    PermitUserRC no
Match all
EOF
/usr/sbin/sshd -t
systemctl reload ssh
# Stop admissions even when the operator is asleep. Never stop supervision,
# erase receipts or put cloud deletion credentials on the worker.
units() {
local state=/srv/wharfie/forge$1
sed "s|/srv/wharfie/forge|$state|g" "$tools/host/wharfie-builder.service" \
    > "/etc/systemd/system/wharfie-builder$1.service"
cat > "/etc/systemd/system/wharfie-drain$1.service" <<EOF
[Unit]
Description=Close this pilot's admission ledger
RequiresMountsFor=$state $kit
[Service]
Type=oneshot
User=builder
UMask=0077
ExecStart=/usr/bin/python3 -E -s -B $tools/supervisor.py $state drain
Restart=on-failure
RestartSec=10s
EOF
cat > "/etc/systemd/system/wharfie-drain$1.timer" <<EOF
[Unit]
Description=Enforce the absolute pilot admission deadline
[Timer]
OnCalendar=$(date -u -d "@$deadline" '+%Y-%m-%d %H:%M:%S UTC')
AccuracySec=1s
Persistent=true
[Install]
WantedBy=timers.target
EOF
}
if [[ -f paired.sh ]]; then
    units -cold
    units -seeded
    systemctl daemon-reload
    test "$deadline" -gt "$(date +%s)"
    # Publish the two actual prepare.py outputs together, only on success.
    printf '{"cold":%s,"seeded":%s}\n' "$(cat cold.json)" "$(cat qualified.json)" > qualifications.tmp
    mv qualifications.tmp qualifications.json
    exit 0
fi
units ''
systemctl daemon-reload
test "$deadline" -gt "$(date +%s)"
systemctl enable --now wharfie-drain.timer
systemctl enable --now wharfie-builder.service
for ((i=0; i<90; ++i)); do
    if worker "$tools/supervisor.py" "$state" status | grep -q '"state":"accepting"'; then
        install -m 0600 /srv/wharfie/profile.json profile.json
        exit 0
    fi
    sleep 1
done
exit 1

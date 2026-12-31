#!/usr/bin/env bash
# Install only on the existing trusted operator host, after building the bundles.
set -euo pipefail
[[ $(id -u) == 0 && $# == 2 ]] || { printf 'Usage: sudo bash deploy/hetzner-runner/install.sh ACCOUNT CHECKOUT\n' >&2; exit 1; }
account=$1
checkout=$2
[[ $account =~ ^[a-z_][a-z0-9_-]*$ && $checkout =~ ^/[a-zA-Z0-9_./-]+$ && -d $checkout && ! -L $checkout ]]
uid=$(id -u "$account")
[[ $uid != 0 ]]
test -s "$checkout/deploy/hetzner-runner/dist/guest.mjs"
test -s "$checkout/deploy/hetzner-runner/dist/wire.mjs"
test -f /etc/imajin/hetzner-runner.json
node_binary=$(command -v node)
[[ $node_binary =~ ^/[a-zA-Z0-9_./-]+$ ]]
"$node_binary" -e 'if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1)'
for path in /var/lib/imajin-hetzner-runner /run/imajin-hetzner-runner \
  /etc/systemd/system/imajin-hetzner-reap.service /etc/systemd/system/imajin-hetzner-reap.timer; do
  current=$path
  while [[ $current != / ]]; do
    [[ ! -L $current ]] || { printf 'Refusing symlink in controller setup\n' >&2; exit 1; }
    current=$(dirname -- "$current")
  done
done
install -d -m 0700 -o "$account" /var/lib/imajin-hetzner-runner /run/imajin-hetzner-runner
cat > /etc/systemd/system/imajin-hetzner-reap.service <<UNIT
[Unit]
Description=Reap idle on-demand Imajin CI VMs (existing operator host)
After=network-online.target
[Service]
Type=oneshot
User=$account
WorkingDirectory=$checkout
Environment=PATH=$(dirname -- "$node_binary"):/usr/bin:/bin
ExecStart=/usr/bin/bash $checkout/scripts/hetzner-runner reap
RuntimeDirectory=imajin-hetzner-runner
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
UMask=0077
LimitCORE=0
UNIT
cat > /etc/systemd/system/imajin-hetzner-reap.timer <<'UNIT'
[Unit]
Description=One-minute ephemeral CI deletion supervision
[Timer]
OnBootSec=30
OnUnitInactiveSec=60
Unit=imajin-hetzner-reap.service
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now imajin-hetzner-reap.timer

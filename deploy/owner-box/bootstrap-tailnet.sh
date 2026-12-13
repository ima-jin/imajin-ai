#!/bin/sh
set -eu
# Public artifacts only. No enrollment credential enters this root process.
case "$(uname -m)" in
  x86_64) arch=amd64; checksum=260dac5f494b7cac5f15afcf52231295e225d7d4200d3cee5af8ba53bc6ccf60 ;;
  aarch64) arch=arm64; checksum=1b73d75f98f3cbc86783b6a8354e1c1935946b025703311cf3dee2ba473b0c14 ;;
  *) printf '%s\n' 'Unsupported owner-box architecture' >&2; exit 1 ;;
esac
archive="/var/cache/tailscale_1.106.5_$arch.tgz"
curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
  "https://pkgs.tailscale.com/stable/tailscale_1.106.5_$arch.tgz" -o "$archive"
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status
install -d -m 0755 /opt/imajin-tailscale
tar -xzf "$archive" --strip-components=1 -C /opt/imajin-tailscale
install -m 0755 /opt/imajin-tailscale/tailscale /usr/bin/tailscale
install -m 0755 /opt/imajin-tailscale/tailscaled /usr/sbin/tailscaled
install -m 0644 /opt/imajin-tailscale/systemd/tailscaled.service /etc/systemd/system/tailscaled.service
install -m 0644 /opt/imajin-tailscale/systemd/tailscaled.defaults /etc/default/tailscaled
systemctl daemon-reload
systemctl enable --now tailscaled
# Local daemon operation only, not tailnet administration or sudo.
/usr/bin/tailscale set --operator=imajin-runner

#!/bin/sh
set -eu
case "$(uname -m)" in
  x86_64) arch=x64; checksum=d804845d34eddc21dc1092b519d643ef40b1f58ec5dec5c22b1f4bd8fabde6c9 ;;
  aarch64) arch=arm64; checksum=524659219d6a207a7400f2bde15d19ba060ffbe0d32a8643319ad67e3bb64c78 ;;
  *) printf '%s\n' 'Unsupported owner-box architecture' >&2; exit 1 ;;
esac
archive="/var/cache/node-v24.16.0-linux-$arch.tar.xz"
curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
  "https://nodejs.org/dist/v24.16.0/node-v24.16.0-linux-$arch.tar.xz" -o "$archive"
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status
install -d -m 0755 /opt/imajin-node /opt/imajin-openclaw
tar -xJf "$archive" --strip-components=1 -C /opt/imajin-node
export PATH="/opt/imajin-node/bin:$PATH"
npm install --global --prefix /opt/imajin-openclaw --ignore-scripts --omit=optional openclaw@2026.11.6
/opt/imajin-node/bin/node /opt/imajin-openclaw/lib/node_modules/openclaw/openclaw.mjs --version

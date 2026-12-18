#!/usr/bin/env bash
# Run from a trusted release checkout. No GitHub or Imajin credentials are read.
set -euo pipefail
if [[ $(id -u) != 0 || $# != 1 || ! $1 =~ ^[a-z_][a-z0-9_-]*\$?$ ]]; then
  printf 'Usage: sudo bash deploy/github-box/setup.sh AGENT_UNIX_USER\n' >&2
  exit 1
fi
agent_user=$1
id "$agent_user" >/dev/null
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
for tool in node openssl git gh update-ca-certificates runuser systemctl; do
  command -v "$tool" >/dev/null
done
gh_version=$(runuser -u "$agent_user" -- gh --version)
if [[ ! $gh_version =~ ^gh\ version\ ([0-9]+)\.([0-9]+)\.([0-9]+) ]] ||
  (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 107) )); then
  printf 'Stock gh 2.107.0 or newer is required for api_host routing; nothing installed\n' >&2
  exit 1
fi
getent group imajin-infer >/dev/null
# Refuse symlinks at privileged write destinations, including parent directories.
for path in /etc/imajin /etc/imajin/github-box /usr/local/libexec/imajin-github-box \
  /usr/local/share/ca-certificates/imajin-github-box.crt \
  /etc/systemd/system/imajin-github-box.service /etc/profile.d/imajin-github-box.sh; do
  current=$path
  while [[ $current != / ]]; do
    [[ ! -L $current ]] || { printf 'Refusing symlink in box setup\n' >&2; exit 1; }
    current=$(dirname -- "$current")
  done
done
install -d -o root -g imajin-infer -m 0750 /etc/imajin/github-box
install -d -o root -g root -m 0755 /usr/local/libexec/imajin-github-box
for file in tls.key tls.crt; do
  [[ ! -L /etc/imajin/github-box/$file ]] || exit 1
done
if ! openssl x509 -checkend 2592000 -noout -in /etc/imajin/github-box/tls.crt >/dev/null 2>&1; then
  # Per-box TLS material; never copied from a bundle or written to the repository.
  (umask 077
    openssl req -x509 -newkey rsa:2048 -noenc -days 365 \
      -subj '/CN=Imajin GitHub box loopback' -addext 'subjectAltName=IP:127.0.0.2' \
      -addext 'basicConstraints=critical,CA:FALSE' \
      -keyout /etc/imajin/github-box/tls.key -out /etc/imajin/github-box/tls.crt >/dev/null 2>&1)
fi
chown root:imajin-infer /etc/imajin/github-box/tls.key /etc/imajin/github-box/tls.crt
chmod 0640 /etc/imajin/github-box/tls.key
chmod 0644 /etc/imajin/github-box/tls.crt
install -o root -g root -m 0644 /etc/imajin/github-box/tls.crt /usr/local/share/ca-certificates/imajin-github-box.crt
update-ca-certificates >/dev/null
install -o root -g root -m 0644 "$source_dir/github-tls.mjs" /usr/local/libexec/imajin-github-box/github-tls.mjs
install -o root -g root -m 0644 "$source_dir/../../packages/openclaw-infer-passthrough/src/local-peer.mjs" /usr/local/libexec/imajin-github-box/local-peer.mjs
[[ ! -L /etc/imajin/github-box/agent-uid ]] || exit 1
id -u "$agent_user" > /etc/imajin/github-box/agent-uid
chmod 0644 /etc/imajin/github-box/agent-uid
cat > /etc/systemd/system/imajin-github-box.service <<'UNIT'
[Unit]
Description=GitHub box HTTPS to agent passthrough (no direct fallback)
After=infer-passthrough.service
[Service]
Type=exec
User=imajin-infer
Group=imajin-infer
ExecStart=/usr/bin/node /usr/local/libexec/imajin-github-box/github-tls.mjs
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
RestrictAddressFamilies=AF_INET AF_UNIX
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
# Non-secret gh routing only. Never call auth login or copy a token.
runuser -u "$agent_user" -- gh config set api_host 127.0.0.2 --host github.com
runuser -u "$agent_user" -- gh config set git_protocol https --host github.com
for origin in 'https://github.com/' 'git@github.com:' 'ssh://git@github.com/'; do
  git config --system --replace-all url.'https://127.0.0.2/github/git/'.insteadOf "$origin" "^${origin//./\\.}$"
done
git config --system credential.'https://127.0.0.2'.helper ''
cat > /etc/profile.d/imajin-github-box.sh <<'PROFILE'
export GH_HOST=github.com
export GH_PROMPT_DISABLED=1
export GH_NO_UPDATE_NOTIFIER=1
export GIT_TERMINAL_PROMPT=0
PROFILE
chmod 0644 /etc/profile.d/imajin-github-box.sh
systemctl daemon-reload
systemctl enable imajin-github-box.service >/dev/null
systemctl restart imajin-github-box.service
printf 'Box routing installed. Configure the plugin local credential channel; see docs/agents/github-git-read-proxy.md.\n'

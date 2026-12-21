#!/usr/bin/env bash
# Run from a trusted release checkout. No GitHub or Imajin credentials are read.
set -euo pipefail
usage() {
  printf 'Usage: sudo bash deploy/github-box/setup.sh AGENT_UNIX_USER [--bridge-uid UID] [--replace]\n' >&2
  exit 1
}
[[ $(id -u) == 0 && $# -ge 1 && $1 =~ ^[a-z_][a-z0-9_-]*\$?$ ]] || usage
agent_user=$1
shift
bridge_uid=
replace=false
while (( $# )); do
  case $1 in
    --bridge-uid)
      [[ $# -ge 2 && -z $bridge_uid ]] || usage
      bridge_uid=$2
      [[ -n $bridge_uid ]] || usage
      shift 2 ;;
    --replace) replace=true; shift ;;
    *) usage ;;
  esac
done
agent_uid=$(id -u "$agent_user")
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
runbook=/usr/share/imajin/docs/github-git-read-proxy.md
for tool in node openssl git gh update-ca-certificates runuser systemctl; do
  command -v "$tool" >/dev/null
done
if [[ -z $bridge_uid ]]; then
  bridge_user=$(systemctl show -p User --value infer-passthrough.service 2>/dev/null) || bridge_user=
  if [[ -z $bridge_user ]] || ! bridge_uid=$(id -u -- "$bridge_user" 2>/dev/null); then
    printf 'Cannot resolve passthrough User= from infer-passthrough.service; supply --bridge-uid UID explicitly; nothing installed\n' >&2
    exit 1
  fi
fi
if ! node -e '
  const valid = process.argv.slice(1).every(v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)));
  process.exit(valid ? 0 : 1);
' "$agent_uid" "$bridge_uid"; then
  printf 'Agent UID and bridge UID must be non-negative safe integers; nothing installed\n' >&2
  exit 1
fi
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
  /etc/systemd/system/imajin-github-box.service /etc/profile.d/imajin-github-box.sh \
  /etc/imajin/github-box/channel.json "$runbook"; do
  current=$path
  while [[ $current != / ]]; do
    [[ ! -L $current ]] || { printf 'Refusing symlink in box setup\n' >&2; exit 1; }
    current=$(dirname -- "$current")
  done
done
channel=/etc/imajin/github-box/channel.json
[[ ! -e $channel || -f $channel ]] || { printf 'Channel configuration must be a regular file\n' >&2; exit 1; }
channel_matches=false
if [[ -f $channel ]] && node -e '
  const fs = require("node:fs");
  try {
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(c && Object.keys(c).length === 4 && c.port === 8789 &&
      c.pluginUid === Number(process.argv[2]) && c.agentUid === Number(process.argv[2]) &&
      c.bridgeUid === Number(process.argv[3]) ? 0 : 1);
  } catch { process.exit(1); }
' "$channel" "$agent_uid" "$bridge_uid"; then
  channel_matches=true
fi
if [[ -e $channel && $channel_matches == false && $replace == false ]]; then
  printf 'Existing channel.json differs; inspect the non-secret configuration and rerun with --replace to change it; nothing installed\n' >&2
  exit 1
fi
install -d -o root -g imajin-infer -m 0750 /etc/imajin/github-box
if [[ $channel_matches == false ]]; then
  channel_tmp=$(mktemp "$channel.XXXXXX")
  trap 'rm -f -- "$channel_tmp"' EXIT
  node -e '
    const uid = Number(process.argv[1]), bridgeUid = Number(process.argv[2]);
    console.log(JSON.stringify({ port: 8789, pluginUid: uid, agentUid: uid, bridgeUid }));
  ' "$agent_uid" "$bridge_uid" > "$channel_tmp"
  chown root:imajin-infer "$channel_tmp"
  chmod 0640 "$channel_tmp"
  mv -T -- "$channel_tmp" "$channel"
  trap - EXIT
fi
# Repair unsafe metadata without replacing an otherwise identical configuration.
[[ $(stat -c '%U:%G' "$channel") == root:imajin-infer ]] || chown root:imajin-infer "$channel"
[[ $(stat -c '%a' "$channel") == 640 ]] || chmod 0640 "$channel"
install -d -o root -g root -m 0755 "$(dirname -- "$runbook")"
install -C -o root -g root -m 0644 "$source_dir/../../docs/agents/github-git-read-proxy.md" "$runbook"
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
printf '%s\n' "$agent_uid" > /etc/imajin/github-box/agent-uid
chown root:imajin-infer /etc/imajin/github-box/agent-uid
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
cat <<STEPS
Box routing installed. Local channel: $channel
Box runbook (agent-readable): $runbook
UIDs: pluginUid=$agent_uid agentUid=$agent_uid bridgeUid=$bridge_uid; channel port=8789.
Remaining steps, in order:
1. Operator UI (operator workstation, select the intended personal/org acting identity):
   /auth/connectors/github — authorize the GitHub installation/connection.
   /auth/agents — bind the agent's GitHub grant to that credential.
2. Agent self-consent: authorize github:read (or github:write if the live grant
   allows it; installations are read-only) through the normal app authorization rail.
3. Configure the plugin as Unix user $agent_user (UID $agent_uid), using this
   githubLocalChannel block; choose scope and all grant fields from your live grant:
   {
     "githubLocalChannel": {
       "port": 8789,
       "passthroughUid": $bridge_uid,
       "agentId": "main",
       "github": {
         "scope": "from your live grant",
         "grantId": "from your live grant",
         "ownerDid": "from your live grant",
         "audienceDid": "from your live grant"
       }
     }
   }
   Restart the plugin to listen on 127.0.0.1:8789, then restart
   infer-passthrough.service to load channel.json (inference stays on 8787).
   The plugin config is not written by setup. Keep the inert hosts.yml
   oauth_token: default placeholder; never run gh auth login or put a token on the box.
STEPS

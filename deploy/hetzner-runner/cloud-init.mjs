import { Buffer } from 'node:buffer';

function cloudFile(path, content, permissions = '0644') {
  return `  - path: ${path}\n    permissions: '${permissions}'\n    encoding: b64\n    content: ${Buffer.from(content).toString('base64')}\n`;
}

export function renderCloudInit({ maxSeconds }, archive, boot) {
  if (!Number.isSafeInteger(maxSeconds) || maxSeconds < 60 || maxSeconds > 86400
    || !/^https:\/\/github\.com\/actions\/runner\/releases\/download\/v[0-9.]+\/actions-runner-linux-x64-[0-9.]+\.tar\.gz$/.test(archive?.url)
    || !/^[a-f0-9]{64}$/.test(archive.sha256)) throw new Error('Pinned x64 runner archive required');
  let files = '';
  let key = '';
  if (boot) {
    if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [a-zA-Z0-9_-]+)?$/.test(boot.sshPublicKey)
      || !/^inst_[A-Za-z0-9_-]+$/.test(boot.instanceId)) throw new Error('Invalid public box bootstrap');
    const authorizedKey = `restrict,command="/usr/local/lib/imajin/ci-channel" ${boot.sshPublicKey}`;
    key = `    ssh_authorized_keys:\n      - ${JSON.stringify(authorizedKey)}\n`;
    files += cloudFile('/etc/imajin/ci-public.json', JSON.stringify({
      instanceId: boot.instanceId, authServiceUrl: boot.authServiceUrl, bootSeconds: boot.bootSeconds,
    }));
    files += cloudFile('/usr/local/lib/imajin/ci-channel', `#!/bin/sh
set -eu
case "$SSH_ORIGINAL_COMMAND" in
  claim) cat /run/imajin-ci/claim-public.json ;;
  claimed) cat /run/imajin-ci/claimed.json ;;
  ready) test -f /run/imajin-ci/fetched.json ;;
  guest) test ! -e /run/imajin-ci/guest-running.mjs || exit 0; umask 077; cat > /run/imajin-ci/guest.pending; mv /run/imajin-ci/guest.pending /run/imajin-ci/guest.mjs ;;
  grant) umask 077; cat > /run/imajin-ci/grant.pending; mv /run/imajin-ci/grant.pending /run/imajin-ci/grant.json ;;
  *) exit 1 ;;
esac
`, '0755');
    files += cloudFile('/usr/local/lib/imajin/ci-node.sh', String.raw`#!/bin/sh
set -eu
archive=/var/cache/imajin-ci-node.tar.xz
curl --fail --silent --show-error --proto '=https' --tlsv1.2 https://nodejs.org/dist/v24.16.0/node-v24.16.0-linux-x64.tar.xz -o "$archive"
printf '%s  %s\n' d804845d34eddc21dc1092b519d643ef40b1f58ec5dec5c22b1f4bd8fabde6c9 "$archive" | sha256sum --check --status
mkdir -p /opt/imajin-node
tar -xJf "$archive" --strip-components=1 -C /opt/imajin-node
`, '0755');
    files += cloudFile('/etc/systemd/system/imajin-ci.path', `[Path]
PathExists=/run/imajin-ci/guest.mjs
Unit=imajin-ci.service
[Install]
WantedBy=multi-user.target
`);
    files += cloudFile('/etc/systemd/system/imajin-ci.service', `[Unit]
After=network-online.target docker.service
[Service]
Type=oneshot
User=imajin-ci
Group=imajin-ci
SupplementaryGroups=docker
WorkingDirectory=/run/imajin-ci
ExecStartPre=/usr/bin/mv /run/imajin-ci/guest.mjs /run/imajin-ci/guest-running.mjs
ExecStart=/opt/imajin-node/bin/node /run/imajin-ci/guest-running.mjs
TimeoutStartSec=${maxSeconds}
UMask=0077
LimitCORE=0
StandardOutput=null
StandardError=null
`);
  }
  return String.raw`#cloud-config
package_update: true
packages:
  - ca-certificates
  - curl
  - docker.io
  - git
  - python3
  - libicu74
  - libssl3t64
  - openssh-server
  - xz-utils
groups: [docker]
users:
  - name: imajin-ci
    shell: /bin/sh
    groups: [docker]
    lock_passwd: true
${key}disable_root: true
ssh_pwauth: false
write_files:
  - path: /etc/systemd/system/imajin-ci-deadline.timer
    permissions: '0644'
    content: |
      [Unit]
      Description=Bound ephemeral CI VM lifetime (poweroff is not deletion)
      [Timer]
      OnBootSec=${maxSeconds}s
      Unit=imajin-ci-deadline.service
      [Install]
      WantedBy=timers.target
  - path: /etc/systemd/system/imajin-ci-deadline.service
    permissions: '0644'
    content: |
      [Service]
      Type=oneshot
      ExecStart=/usr/bin/systemctl poweroff
${files}runcmd:
  - [systemctl, enable, --now, imajin-ci-deadline.timer]
  - [systemctl, enable, --now, docker]
  - [mkdir, -p, /srv/ci/pnpm-store, /srv/ci/turbo-cache, /srv/ci/work, /run/imajin-ci]
  - [chown, 'imajin-ci:imajin-ci', /srv/ci/work]
  - [mount, -t, tmpfs, -o, 'size=2G,mode=0700,nosuid,nodev', tmpfs, /run/imajin-ci]
  - [mkdir, -p, /run/imajin-ci/runner]
  - [curl, --fail, --silent, --show-error, --proto, '=https', --proto-redir, '=https', --tlsv1.2, --location, --output, /run/imajin-ci/runner.tar.gz, '${archive.url}']
  - [sh, -c, "printf '%s  %s\\n' '${archive.sha256}' /run/imajin-ci/runner.tar.gz | sha256sum --check --status"]
  - [tar, -xzf, /run/imajin-ci/runner.tar.gz, -C, /run/imajin-ci/runner]
  - [chown, -R, 'imajin-ci:imajin-ci', /run/imajin-ci]
${boot ? '  - [sh, /usr/local/lib/imajin/ci-node.sh]\n  - [systemctl, daemon-reload]\n  - [systemctl, enable, --now, imajin-ci.path]\n' : ''}
`;
}

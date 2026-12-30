/** Public bootstrap only. Credential delivery is deliberately a separate vault rail. */
export function renderCloudInit({ maxSeconds }, archive) {
  if (!Number.isSafeInteger(maxSeconds) || maxSeconds < 60 || maxSeconds > 86400
    || !/^https:\/\/github\.com\/actions\/runner\/releases\/download\/v[0-9.]+\/actions-runner-linux-x64-[0-9.]+\.tar\.gz$/.test(archive?.url)
    || !/^[a-f0-9]{64}$/.test(archive.sha256)) throw new Error('Pinned x64 runner archive required');
  return `#cloud-config
package_update: true
packages:
  - ca-certificates
  - curl
  - docker.io
  - git
  - python3
  - libicu74
  - libssl3t64
users:
  - name: imajin-ci
    shell: /usr/sbin/nologin
    groups: [docker]
    lock_passwd: true
disable_root: true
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
runcmd:
  - [systemctl, enable, --now, imajin-ci-deadline.timer]
  - [systemctl, enable, --now, docker]
  - [mkdir, -p, /srv/ci/pnpm-store, /srv/ci/turbo-cache, /run/imajin-ci]
  - [mount, -t, tmpfs, -o, 'size=2G,mode=0700,nosuid,nodev', tmpfs, /run/imajin-ci]
  - [mkdir, -p, /run/imajin-ci/runner]
  - [curl, --fail, --silent, --show-error, --proto, '=https', --proto-redir, '=https', --tlsv1.2, --location, --output, /run/imajin-ci/runner.tar.gz, '${archive.url}']
  - [sh, -c, "printf '%s  %s\\\\n' '${archive.sha256}' /run/imajin-ci/runner.tar.gz | sha256sum --check --status"]
  - [tar, -xzf, /run/imajin-ci/runner.tar.gz, -C, /run/imajin-ci/runner]
  - [chown, -R, 'imajin-ci:imajin-ci', /run/imajin-ci]
`;
}

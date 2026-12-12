import { readFileSync } from 'node:fs';
import process from 'node:process';
import console from 'node:console';
import { resolve } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { validateConfig } from './runner.mjs';
import { OPENCLAW_VERSION } from './identity.mjs';

const NODE_VERSION = '24.22.1';
const RUNTIME = '/opt/imajin-runtime';

const SERVICE = `[Unit]
Description=Imajin owner-box claim and template install
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
User=imajin-runner
Group=imajin-runner
StateDirectory=imajin-runner
StateDirectoryMode=0700
UMask=0077
RuntimeDirectory=imajin-runner
ExecStart=/usr/bin/flock -n /run/imajin-runner/install.lock /opt/imajin-runtime/node_modules/node/bin/node /usr/local/lib/imajin/runner.mjs
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
LimitCORE=0
ReadWritePaths=/var/lib/imajin-runner
TimeoutStartSec=22000
StandardOutput=journal+console
[Install]
WantedBy=multi-user.target`;

function cloudFile(path, permissions, content) {
  const indented = content.trimEnd().split('\n').map(line => '      ' + line).join('\n');
  return `  - path: ${path}\n    owner: root:root\n    permissions: '${permissions}'\n    content: |\n${indented}\n`;
}

export function renderCloudInit(kernelOrigin, instanceId) {
  const config = validateConfig({ kernelOrigin, instanceId,
    stateDir: '/var/lib/imajin-runner' });
  const runner = readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8');
  const files = [
    cloudFile('/usr/local/lib/imajin/runner.mjs', '0644', runner),
    ...['install.mjs', 'install-contract.mjs', 'identity.mjs'].map(name =>
      cloudFile(`/usr/local/lib/imajin/${name}`, '0644', readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'))),
    cloudFile('/etc/imajin/box-claim.json', '0644', JSON.stringify(config)),
    cloudFile('/etc/systemd/system/imajin-box-claim.service', '0644', SERVICE),
    cloudFile('/etc/systemd/system/imajin-box-install.timer', '0644', `[Unit]
Description=Poll owner-box template selection
[Timer]
OnBootSec=60
OnUnitInactiveSec=60
Unit=imajin-box-claim.service
[Install]
WantedBy=timers.target`),
  ].join('');
  return `#cloud-config
package_update: true
packages: [nodejs, npm, git, util-linux, dbus-user-session]
users:
  - default
  - name: imajin-runner
    system: true
    homedir: /var/lib/imajin-runner
    shell: /usr/sbin/nologin
write_files:
${files}runcmd:
  - [npm, install, --prefix, ${RUNTIME}, --no-audit, --no-fund, node@${NODE_VERSION}]
  - [env, 'PATH=${RUNTIME}/node_modules/node/bin:/usr/bin:/bin', npm, install, --prefix, ${RUNTIME}, --no-audit, --no-fund, openclaw@${OPENCLAW_VERSION}]
  - [systemctl, daemon-reload]
  - [loginctl, enable-linger, imajin-runner]
  - [sh, -c, 'systemctl start user@$(id -u imajin-runner).service']
  - [systemctl, enable, --now, imajin-box-install.timer]
  - [systemctl, enable, --now, imajin-box-claim.service]
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.stdout.write(renderCloudInit(process.argv[2], process.argv[3])); }
  catch { console.error('Usage: node cloud-init.mjs https://kernel-origin inst_ID'); process.exitCode = 1; }
}

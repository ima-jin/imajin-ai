import { readFile, writeFile, mkdir, copyFile, lstat, chmod } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateConfig, validateRelease, trustedPath, STATE, UNITS, SERVICE, systemd } from './update.mjs';

export const LIBEXEC = '/usr/local/libexec/imajin-agent-passthrough';
export const TIMER = 'imajin-agent-passthrough-update.timer';
export const UPDATE_SERVICE = 'imajin-agent-passthrough-update.service';
export const UPDATE_UNIT = `[Unit]
Description=Pull kernel-approved agent passthrough release
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/flock -n ${STATE}/update.lock /usr/bin/node ${LIBEXEC}/update.mjs
TimeoutStartSec=300
UMask=0077
`;
export const TIMER_UNIT = `[Unit]
Description=Check kernel-approved agent passthrough release
[Timer]
OnBootSec=2min
OnUnitActiveSec=15min
RandomizedDelaySec=60
Persistent=true
[Install]
WantedBy=timers.target
`;

export async function install(pluginConfig, {
  dryRun = false, root = '', ctl = systemd, trust = trustedPath,
  loadRelease = async () => JSON.parse(await readFile(new URL('./release.json', import.meta.url), 'utf8')),
  execute = (...args) => execFileSync(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }),
} = {}) {
  const config = validateConfig(pluginConfig);
  const steps = [
    'Validate HTTPS kernel origin, agent DID, owner actAs and existing private keypair path',
    'Install root-owned updater and non-secret configuration; never copy a credential',
    'Verify kernel-approved SHA/digest; candidate 127.0.0.1:8788 in agent mode',
    'Atomically promote 127.0.0.1:8787; restore old unit/drop-ins/current on failure',
    'Enable passthrough service and 15-minute kernel-attested updater timer',
    'MCP registration pending: waiting on ima-jin/openclaw-imajin-plugin#152',
  ];
  if (dryRun) return { steps, installed: false };
  const release = validateRelease(await loadRelease());
  await Promise.all([LIBEXEC, '/var/lib/imajin', STATE, '/etc/imajin', UNITS].map(async directory => {
    await mkdir(`${root}${directory}`, { recursive: true, mode: 0o755 });
    await trust(`${root}${directory}`);
    if (['/var/lib/imajin', STATE].includes(directory)) await chmod(`${root}${directory}`, 0o755);
  }));
  await Promise.all([`${LIBEXEC}/update.mjs`, '/etc/imajin/agent-passthrough.json', `${UNITS}/${UPDATE_SERVICE}`, `${UNITS}/${TIMER}`].map(async path => {
    try { await lstat(`${root}${path}`); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    await trust(`${root}${path}`);
  }));
  // A dedicated runtime account has no access to the updater's agent keypair.
  try { execute('/usr/bin/id', '-u', 'imajin-infer'); } catch {
    execute('/usr/sbin/useradd', '--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', 'imajin-infer');
  }
  await copyFile(fileURLToPath(new URL('./update.mjs', import.meta.url)), `${root}${LIBEXEC}/update.mjs`);
  await chmod(`${root}${LIBEXEC}/update.mjs`, 0o644);
  await writeFile(`${root}/etc/imajin/agent-passthrough.json`, JSON.stringify({ ...config, initialSha: release.sha }), { mode: 0o600 });
  await chmod(`${root}/etc/imajin/agent-passthrough.json`, 0o600);
  await writeFile(`${root}${UNITS}/${UPDATE_SERVICE}`, UPDATE_UNIT, { mode: 0o644 });
  await writeFile(`${root}${UNITS}/${TIMER}`, TIMER_UNIT, { mode: 0o644 });
  ctl('daemon-reload');
  // Timer is enabled only after successful first install or transactional takeover.
  ctl('start', UPDATE_SERVICE);
  ctl('enable', SERVICE);
  ctl('enable', '--now', TIMER);
  return { steps, installed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const dryRun = args[0] === '--dry-run';
    if (dryRun) args.shift();
    if (args.length !== 1 || (!dryRun && process.getuid?.() !== 0)) throw new Error('Usage: root node install.mjs [--dry-run] /absolute/openclaw.json');
    const document = JSON.parse(await readFile(args[0], 'utf8'));
    const { steps } = await install(document.plugins.entries.imajin.config, { dryRun });
    for (const step of steps) console.log(`agent-passthrough: ${dryRun ? 'dry-run: ' : ''}${step}`);
  } catch {
    console.error('Agent passthrough install failed; check config, Node 22+, systemd and service rollback state');
    process.exitCode = 1;
  }
}

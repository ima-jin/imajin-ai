import { readFile, writeFile, mkdir, copyFile, lstat, chmod, chown } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateConfig, validateRelease, trustedPath, STATE, UNITS, SERVICE, systemd,
  PassthroughFailure, reasonCode, reportFailure, updaterFailure, readConfig } from './update.mjs';

export const LIBEXEC = '/usr/local/libexec/imajin-agent-passthrough';
export const TIMER = 'imajin-agent-passthrough-update.timer';
export const UPDATE_SERVICE = 'imajin-agent-passthrough-update.service';
export const SOURCE_ERROR = "Installer source refused: the bundle's passthrough/ directory, install.mjs, update.mjs, release.json and all parent directories must be root-owned, not writable by non-root users, and not symlinks. Place the bundle in a trusted root-owned path before running.";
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

export function initialUpdateFailure(ctl, execute) {
  try {
    const invocation = ctl('show', '--property=InvocationID', '--value', UPDATE_SERVICE);
    if (!/^[a-f0-9]{32}$/.test(invocation)) return new PassthroughFailure('initial_update_failed');
    return updaterFailure(execute('/usr/bin/journalctl', '--boot', '--no-pager', '--output=cat',
      '--lines=50', `--unit=${UPDATE_SERVICE}`, `_SYSTEMD_INVOCATION_ID=${invocation}`));
  } catch {
    return new PassthroughFailure('initial_update_failed');
  }
}

export async function install(pluginConfig, {
  dryRun = false, root = '', ctl = systemd, trust = trustedPath, setOwner = chown,
  loadRelease = async () => JSON.parse(await readFile(new URL('./release.json', import.meta.url), 'utf8')),
  execute = (...args) => execFileSync(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }),
} = {}) {
  try {
    await Promise.all(['install.mjs', 'update.mjs', 'release.json']
      .map(name => trust(fileURLToPath(new URL(`./${name}`, import.meta.url)))));
  } catch (error) {
    const reasons = new Map([
      ['path_symlink', 'source_symlink'], ['path_not_root_owned', 'source_not_root_owned'],
      ['path_writable', 'source_writable'], ['path_unavailable', 'source_unavailable'],
    ]);
    throw new PassthroughFailure(reasons.get(reasonCode(error)) ?? 'source_refused', SOURCE_ERROR);
  }
  const config = validateConfig(pluginConfig);
  async function normalize(path, mode) {
    try {
      await setOwner(`${root}${path}`, 0, 0);
      await chmod(`${root}${path}`, mode);
    } catch {
      throw new PassthroughFailure('ownership_normalization_failed');
    }
  }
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
    await normalize(directory, 0o755);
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
  await normalize(`${LIBEXEC}/update.mjs`, 0o644);
  await writeFile(`${root}/etc/imajin/agent-passthrough.json`, JSON.stringify({ ...config, initialSha: release.sha }), { mode: 0o644 });
  await normalize('/etc/imajin/agent-passthrough.json', 0o644);
  await writeFile(`${root}${UNITS}/${UPDATE_SERVICE}`, UPDATE_UNIT, { mode: 0o644 });
  await normalize(`${UNITS}/${UPDATE_SERVICE}`, 0o644);
  await writeFile(`${root}${UNITS}/${TIMER}`, TIMER_UNIT, { mode: 0o644 });
  await normalize(`${UNITS}/${TIMER}`, 0o644);
  ctl('daemon-reload');
  // Timer is enabled only after successful first install or transactional takeover.
  try { ctl('start', UPDATE_SERVICE); } catch {
    throw initialUpdateFailure(ctl, execute);
  }
  ctl('enable', SERVICE);
  ctl('enable', '--now', TIMER);
  return { steps, installed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const dryRun = args[0] === '--dry-run';
    if (dryRun) args.shift();
    if (args.length !== 1 || (!dryRun && process.getuid?.() !== 0)) throw new PassthroughFailure('usage_invalid');
    const document = await readConfig(args[0]);
    const { steps } = await install(document?.plugins?.entries?.imajin?.config, { dryRun });
    for (const step of steps) console.log(`agent-passthrough: ${dryRun ? 'dry-run: ' : ''}${step}`);
  } catch (error) {
    if (error instanceof PassthroughFailure && error.message === SOURCE_ERROR) console.error(SOURCE_ERROR);
    reportFailure('Agent passthrough install failed', error, 'install_failed');
    process.exitCode = 1;
  }
}

import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, readlink, symlink, lstat, rm, cp, chmod } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RELEASE_PATH = '/auth/api/agents/passthrough/release';
export const STATE = '/var/lib/imajin/agent-passthrough';
export const UNITS = '/etc/systemd/system';
export const SERVICE = 'infer-passthrough.service';
export const MAX_ARTIFACT = 32 * 1024 * 1024;

export async function trustedPath(path, inspect = lstat) {
  for (let current = path; ; current = dirname(current)) {
    const info = await inspect(current);
    if (info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error('Updater paths must be root-owned and not writable by other users');
    }
    if (dirname(current) === current) break;
  }
}

export function validateConfig(config) {
  const url = new URL(config.nodeUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !/^did:[a-z0-9]+:[^\s]+$/.test(config.did) || !/^did:[a-z0-9]+:[^\s]+$/.test(config.actAs) ||
      typeof config.keypairPath !== 'string' || !isAbsolute(config.keypairPath) ||
      config.keypairPath.startsWith('/path/to/')) throw new Error('Invalid agent updater configuration');
  return { nodeUrl: url.origin, did: config.did, actAs: config.actAs, keypairPath: config.keypairPath };
}

export async function httpsRead(url, options = {}, limit = MAX_ARTIFACT) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('HTTPS required');
  const response = await fetch(target, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Kernel request refused');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      await response.body.cancel().catch(() => {});
      throw new Error('Kernel response too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Same signed app-token mint contract used by the agent plugin; no persisted bearer. */
export async function agentToken(config, read = httpsRead, { inspect = lstat, readKey = readFile } = {}) {
  const keyInfo = await inspect(config.keypairPath);
  if (!keyInfo.isFile() || keyInfo.isSymbolicLink() || (keyInfo.mode & 0o077) !== 0) {
    throw new Error('Agent keypair must be a private regular file');
  }
  const keypair = JSON.parse(await readKey(config.keypairPath, 'utf8'));
  if (keypair.did && keypair.did !== config.did) throw new Error('Agent keypair DID mismatch');
  let seed = keypair.privateKey;
  if (typeof seed !== 'string') throw new Error('Agent keypair missing');
  if (seed.startsWith('302e020100300506032b657004220420') && seed.length === 96) seed = seed.slice(32);
  if (!/^[a-fA-F0-9]{64}$/.test(seed)) throw new Error('Invalid agent keypair');
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${seed}`, 'hex'),
    format: 'der', type: 'pkcs8' });
  const nonce = randomBytes(16).toString('hex');
  const timestamp = new Date().toISOString();
  const signature = sign(null, Buffer.from(`${config.did}:${config.actAs}:${nonce}:${timestamp}`), key).toString('hex');
  const minted = JSON.parse((await read(`${config.nodeUrl}/auth/api/apps/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appDid: config.did, principalDid: config.actAs, nonce, timestamp, signature }),
  }, 64 * 1024)).toString());
  if (typeof minted.token !== 'string' || !minted.token) throw new Error('Agent token unavailable');
  return minted.token;
}

export function validateRelease(release) {
  if (!/^[a-f0-9]{40}$/.test(release.sha) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
      release.format !== 'mjs.gz' || !Number.isSafeInteger(release.bytes) ||
      release.bytes < 1 || release.bytes > MAX_ARTIFACT ||
      release.artifactPath !== `${RELEASE_PATH}/${release.sha}/artifact`) throw new Error('Invalid release metadata');
  return release;
}

export function verifyArtifact(release, artifact) {
  validateRelease(release);
  if (artifact.length !== release.bytes || createHash('sha256').update(artifact).digest('hex') !== release.sha256) {
    throw new Error('Artifact digest mismatch');
  }
  // A single compressed module, not an archive: no paths, links or file modes to trust.
  return gunzipSync(artifact, { maxOutputLength: 128 * 1024 * 1024 });
}

export function systemd(...args) {
  return execFileSync('/usr/bin/systemctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function health(port, remaining = 10) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    const body = await response.json();
    if (response.ok && body.ok === true && body.authMode === 'agent' && body.credentialRequired === true) return;
  } catch { /* Only fixed, non-secret diagnostics leave this updater. */ }
  if (remaining > 1) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return health(port, remaining - 1);
  }
  throw new Error('Agent-mode health check failed');
}

export function serviceUnit(config, current) {
  return `[Unit]
Description=Imajin agent-mode passthrough
After=network-online.target
[Service]
Type=exec
User=imajin-infer
Group=imajin-infer
WorkingDirectory=${current}
Environment=INFER_PROXY_AUTH_MODE=agent
Environment=INFER_PROXY_HOST=127.0.0.1
Environment=INFER_PROXY_PORT=8787
Environment=KERNEL_BASE_URL=${config.nodeUrl}
ExecStart=/usr/bin/node ${current}/server.mjs
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
`;
}

async function exists(path) {
  try { await lstat(path); return true; } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function pointCurrent(state, target) {
  const temporary = join(state, 'current.next');
  await rm(temporary, { force: true });
  await symlink(target, temporary, 'junction');
  await rename(temporary, join(state, 'current'));
}

async function snapshotService(state, units, ctl, check, trust) {
  const unit = join(units, SERVICE);
  const dropins = `${unit}.d`;
  const backup = join(state, `takeover-${Date.now()}-${randomBytes(4).toString('hex')}`);
  await mkdir(backup, { mode: 0o700 });
  const hadUnit = await exists(unit);
  const hadDropins = await exists(dropins);
  if (hadUnit) await trust(unit);
  if (hadDropins) await trust(dropins);
  let wasActive = false;
  try { wasActive = ctl('is-active', SERVICE) === 'active'; } catch { /* Fresh install. */ }
  // Never restore a host-static service in front of provisioned agent traffic.
  if (wasActive && hadUnit) await check(8787);
  if (hadUnit) await cp(unit, join(backup, 'service'), { recursive: true, dereference: false });
  return { unit, dropins, backup, hadUnit, hadDropins, wasActive };
}

async function restoreService(snapshot, state, prior, point, ctl, check) {
  const { unit, dropins, backup, hadUnit, hadDropins, wasActive } = snapshot;
  try {
    if (prior) await point(prior);
    else await rm(join(state, 'current'), { force: true });
    if (hadUnit) await cp(join(backup, 'service'), unit, { recursive: true, dereference: false });
    else await rm(unit, { force: true });
    if (hadDropins && await exists(join(backup, 'dropins'))) await rename(join(backup, 'dropins'), dropins);
    ctl('daemon-reload');
    if (wasActive) {
      ctl('restart', SERVICE);
      await check(8787);
    } else ctl('stop', SERVICE);
  } catch {
    throw new Error('Update failed and rollback is unhealthy; operator attention required');
  }
}

/** Filesystem/systemd seam also exercises hand-installed units and drop-in rollback. */
export async function promote(config, release, artifact, {
  state = STATE, units = UNITS, ctl = systemd, check = health, trust = trustedPath,
  checkContinue = () => { /* CLI supplies interruption state. */ },
  point = target => pointCurrent(state, target),
  candidate = (directory) => execFileSync('/usr/bin/systemd-run', [
    '--unit=infer-passthrough-candidate', '--collect', '--service-type=exec',
    '--uid=imajin-infer', `--working-directory=${directory}`,
    '--property=NoNewPrivileges=true', '--property=ProtectSystem=strict',
    '--property=ProtectHome=true', '--property=PrivateTmp=true',
    '--property=TimeoutStopSec=10s', '--property=KillMode=control-group',
    '--setenv=INFER_PROXY_AUTH_MODE=agent', '--setenv=INFER_PROXY_HOST=127.0.0.1',
    '--setenv=INFER_PROXY_PORT=8788', `--setenv=KERNEL_BASE_URL=${config.nodeUrl}`,
    '/usr/bin/node', join(directory, 'server.mjs'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] }),
} = {}) {
  const source = verifyArtifact(release, artifact);
  await mkdir(state, { recursive: true, mode: 0o755 });
  await trust(state);
  await chmod(state, 0o755);
  await trust(units);
  const current = join(state, 'current');
  const target = join(state, 'releases', release.sha);
  const prior = await exists(current) ? await readlink(current) : null;
  if (prior === target) {
    await check(8787);
    return 'same-SHA no-op';
  }
  await mkdir(join(state, 'releases'), { recursive: true, mode: 0o755 });
  await trust(join(state, 'releases'));
  await chmod(join(state, 'releases'), 0o755);
  await mkdir(target, { recursive: true, mode: 0o755 });
  await trust(target);
  await chmod(target, 0o755);
  if (await exists(join(target, 'server.mjs'))) await trust(join(target, 'server.mjs'));
  await writeFile(join(target, 'server.mjs'), source, { mode: 0o644 });
  await chmod(join(target, 'server.mjs'), 0o644);
  const snapshot = await snapshotService(state, units, ctl, check, trust);
  const { unit, dropins, backup, hadDropins } = snapshot;
  let candidateStarted = false;
  let changed = false;
  try {
    checkContinue();
    candidateStarted = true;
    await candidate(target);
    await check(8788);
    checkContinue();
    ctl('is-active', '--quiet', 'infer-passthrough-candidate.service');
    ctl('stop', 'infer-passthrough-candidate.service');
    candidateStarted = false;
    changed = true;
    if (hadDropins) await rename(dropins, join(backup, 'dropins'));
    await writeFile(`${unit}.next`, serviceUnit(config, current), { mode: 0o644 });
    await rename(`${unit}.next`, unit);
    await point(target);
    checkContinue();
    ctl('daemon-reload');
    ctl('restart', SERVICE);
    await check(8787);
    checkContinue();
    return 'promoted';
  } catch {
    if (changed) {
      await restoreService(snapshot, state, prior, point, ctl, check);
    }
    throw new Error('Update failed; previous service restored');
  } finally {
    if (candidateStarted) ctl('stop', 'infer-passthrough-candidate.service');
  }
}

export async function update(config, dependencies = {}) {
  const initialSha = config.initialSha;
  config = validateConfig(config);
  const read = dependencies.read ?? httpsRead;
  const token = await agentToken(config, read, dependencies.keyFiles);
  dependencies.checkContinue?.();
  const options = { headers: { Authorization: `Bearer ${token}` } };
  const release = validateRelease(JSON.parse((await read(`${config.nodeUrl}${RELEASE_PATH}`, options, 64 * 1024)).toString()));
  if (initialSha && !await exists(join(dependencies.state ?? STATE, 'current')) && release.sha !== initialSha) {
    throw new Error('Initial production pin changed; download a fresh provision bundle');
  }
  const artifact = await read(`${config.nodeUrl}${release.artifactPath}`, options, release.bytes);
  dependencies.checkContinue?.();
  return promote(config, release, artifact, dependencies);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  try {
    if (process.getuid?.() !== 0 || process.argv.length !== 2) throw new Error('Root required');
    await Promise.all([STATE, UNITS, '/etc/imajin/agent-passthrough.json', fileURLToPath(import.meta.url)]
      .map(path => trustedPath(path)));
    const config = JSON.parse(await readFile('/etc/imajin/agent-passthrough.json', 'utf8'));
    console.log(`agent-passthrough: ${await update(config, {
      checkContinue: () => { if (interrupted) throw new Error('Update interrupted'); },
    })}`);
  } catch {
    console.error('agent-passthrough update refused or failed; inspect service and retained rollback files');
    process.exitCode = 1;
  }
}

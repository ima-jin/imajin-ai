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

const REASONS = new Set([
  'path_symlink', 'path_not_root_owned', 'path_writable', 'path_unavailable',
  'source_symlink', 'source_not_root_owned', 'source_writable', 'source_unavailable',
  'source_refused', 'ownership_normalization_failed',
  'config_invalid', 'https_required', 'request_failed', 'response_too_large',
  'keypair_unsafe', 'keypair_did_mismatch', 'keypair_missing', 'keypair_invalid',
  'token_unavailable', 'token_failed', 'release_invalid', 'release_failed', 'artifact_failed',
  'digest_mismatch', 'artifact_invalid', 'candidate_unhealthy', 'live_unhealthy',
  'promotion_failed', 'rollback_unhealthy', 'initial_pin_changed', 'root_required',
  'update_interrupted', 'update_failed', 'install_failed', 'initial_update_failed', 'usage_invalid',
]);
const TOKEN_CODES = new Set(['no_live_grant', 'app_not_registered', 'database_timeout']);

function safeReason(reason) {
  if (typeof reason !== 'string') return false;
  if (REASONS.has(reason)) return true;
  const match = /^(token|release|artifact)_refused:([1-5]\d{2})(?:\/([a-z_]+))?$/.exec(reason);
  return !!match && match[0] === reason && (!match[3] || (match[1] === 'token' && TOKEN_CODES.has(match[3])));
}

export class PassthroughFailure extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = safeReason(reason) ? reason : 'update_failed';
  }
}

export function reasonCode(error, fallback = 'update_failed') {
  return error instanceof PassthroughFailure && safeReason(error.reason) ? error.reason : fallback;
}

export function reportFailure(prefix, error, fallback, log = console.error) {
  log(`${prefix}: ${reasonCode(error, fallback)}`);
}

export function updaterFailure(output) {
  for (const line of String(output).split('\n')) {
    const prefix = 'agent-passthrough update failed: ';
    if (line.startsWith(prefix) && safeReason(line.slice(prefix.length))) {
      return new PassthroughFailure(line.slice(prefix.length));
    }
  }
  return new PassthroughFailure('initial_update_failed');
}

async function failureAt(reason, operation) {
  try { return await operation(); } catch (error) {
    throw new PassthroughFailure(reasonCode(error, reason));
  }
}

export async function readConfig(path, read = readFile) {
  return failureAt('config_invalid', async () => JSON.parse(await read(path, 'utf8')));
}

export async function trustedPath(path, inspect = lstat) {
  for (let current = path; ; current = dirname(current)) {
    const info = await failureAt('path_unavailable', () => inspect(current));
    if (info.isSymbolicLink()) throw new PassthroughFailure('path_symlink', 'Updater paths must be root-owned; no symlinks');
    if (info.uid !== 0) throw new PassthroughFailure('path_not_root_owned', 'Updater paths must be root-owned');
    if ((info.mode & 0o022) !== 0) throw new PassthroughFailure('path_writable', 'Updater paths must be root-owned and not writable by other users');
    if (dirname(current) === current) break;
  }
}

export function validateConfig(config) {
  let url;
  try { url = new URL(config?.nodeUrl); } catch { throw new PassthroughFailure('config_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !/^did:[a-z0-9]+:[^\s]+$/.test(config.did) || !/^did:[a-z0-9]+:[^\s]+$/.test(config.actAs) ||
      typeof config.keypairPath !== 'string' || !isAbsolute(config.keypairPath) ||
      config.keypairPath.startsWith('/path/to/')) throw new PassthroughFailure('config_invalid', 'Invalid agent updater configuration');
  return { nodeUrl: url.origin, did: config.did, actAs: config.actAs, keypairPath: config.keypairPath };
}

export async function httpsRead(url, options = {}, limit = MAX_ARTIFACT) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) throw new PassthroughFailure('https_required', 'HTTPS required');
  const response = await failureAt('request_failed', () =>
    fetch(target, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000) }));
  if (!response.ok) throw await refusedResponse(target, response);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      throw new PassthroughFailure('response_too_large', 'Kernel response too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function refusedResponse(target, response) {
  let kind = 'artifact';
  if (target.pathname === '/auth/api/apps/token') kind = 'token';
  else if (target.pathname === RELEASE_PATH) kind = 'release';
  let code = '';
  if (kind === 'token') {
    // Bound error bodies too. Never include free-form error text or unknown codes.
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 64 * 1024) break;
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (TOKEN_CODES.has(body?.code)) code = `/${body.code}`;
    } catch { /* HTTP status alone is still actionable. */ }
  }
  return new PassthroughFailure(`${kind}_refused:${response.status}${code}`, 'Kernel request refused');
}

/** Same signed app-token mint contract used by the agent plugin; no persisted bearer. */
export async function agentToken(config, read = httpsRead, { inspect = lstat, readKey = readFile } = {}) {
  const keyInfo = await failureAt('keypair_missing', () => inspect(config.keypairPath));
  if (!keyInfo.isFile() || keyInfo.isSymbolicLink() || (keyInfo.mode & 0o077) !== 0) {
    throw new PassthroughFailure('keypair_unsafe', 'Agent keypair must be a private regular file');
  }
  const keypair = await failureAt('keypair_invalid', async () => JSON.parse(await readKey(config.keypairPath, 'utf8')));
  if (!keypair || typeof keypair !== 'object') throw new PassthroughFailure('keypair_invalid');
  if (keypair.did && keypair.did !== config.did) throw new PassthroughFailure('keypair_did_mismatch', 'Agent keypair DID mismatch');
  let seed = keypair.privateKey;
  if (typeof seed !== 'string') throw new PassthroughFailure('keypair_missing', 'Agent keypair missing');
  if (seed.startsWith('302e020100300506032b657004220420') && seed.length === 96) seed = seed.slice(32);
  if (!/^[a-fA-F0-9]{64}$/.test(seed)) throw new PassthroughFailure('keypair_invalid', 'Invalid agent keypair');
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${seed}`, 'hex'),
    format: 'der', type: 'pkcs8' });
  const nonce = randomBytes(16).toString('hex');
  const timestamp = new Date().toISOString();
  const signature = sign(null, Buffer.from(`${config.did}:${config.did}:${nonce}:${timestamp}`), key).toString('hex');
  const minted = await failureAt('token_unavailable', async () => JSON.parse((await read(`${config.nodeUrl}/auth/api/apps/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appDid: config.did, principalDid: config.did, nonce, timestamp, signature }),
  }, 64 * 1024)).toString()));
  if (typeof minted?.token !== 'string' || !minted.token) throw new PassthroughFailure('token_unavailable', 'Agent token unavailable');
  return minted.token;
}

export function validateRelease(release) {
  if (!release || !/^[a-f0-9]{40}$/.test(release.sha) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
      release.format !== 'mjs.gz' || !Number.isSafeInteger(release.bytes) ||
      release.bytes < 1 || release.bytes > MAX_ARTIFACT ||
      release.artifactPath !== `${RELEASE_PATH}/${release.sha}/artifact`) throw new PassthroughFailure('release_invalid', 'Invalid release metadata');
  return release;
}

export function verifyArtifact(release, artifact) {
  validateRelease(release);
  if (artifact.length !== release.bytes || createHash('sha256').update(artifact).digest('hex') !== release.sha256) {
    throw new PassthroughFailure('digest_mismatch', 'Artifact digest mismatch');
  }
  // A single compressed module, not an archive: no paths, links or file modes to trust.
  try { return gunzipSync(artifact, { maxOutputLength: 128 * 1024 * 1024 }); }
  catch { throw new PassthroughFailure('artifact_invalid'); }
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
  throw new PassthroughFailure(port === 8788 ? 'candidate_unhealthy' : 'live_unhealthy', 'Agent-mode health check failed');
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
    throw new PassthroughFailure('rollback_unhealthy', 'Update failed and rollback is unhealthy; operator attention required');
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
  let phase = 'candidate_unhealthy';
  try {
    checkContinue();
    // Probe the same symlink/server.mjs path shape used by the promoted unit.
    const candidatePath = join(state, 'candidate');
    await rm(candidatePath, { force: true });
    await symlink(target, candidatePath, 'junction');
    candidateStarted = true;
    await candidate(candidatePath);
    await check(8788);
    checkContinue();
    ctl('is-active', '--quiet', 'infer-passthrough-candidate.service');
    ctl('stop', 'infer-passthrough-candidate.service');
    candidateStarted = false;
    phase = 'promotion_failed';
    changed = true;
    if (hadDropins) await rename(dropins, join(backup, 'dropins'));
    await writeFile(`${unit}.next`, serviceUnit(config, current), { mode: 0o644 });
    await rename(`${unit}.next`, unit);
    await point(target);
    checkContinue();
    ctl('daemon-reload');
    ctl('restart', SERVICE);
    phase = 'live_unhealthy';
    await check(8787);
    checkContinue();
    return 'promoted';
  } catch (error) {
    if (changed) {
      await restoreService(snapshot, state, prior, point, ctl, check);
    }
    throw new PassthroughFailure(reasonCode(error, phase), 'Update failed; previous service restored');
  } finally {
    if (candidateStarted) {
      // Preserve the original failure even if candidate cleanup also fails.
      try { ctl('stop', 'infer-passthrough-candidate.service'); } catch { /* Retain original reason. */ }
    }
  }
}

export async function update(config, dependencies = {}) {
  const initialSha = config?.initialSha;
  config = validateConfig(config);
  const read = dependencies.read ?? httpsRead;
  const token = await failureAt('token_failed', () => agentToken(config, read, dependencies.keyFiles));
  dependencies.checkContinue?.();
  const options = { headers: { Authorization: `Bearer ${token}` } };
  const release = await failureAt('release_failed', async () =>
    validateRelease(JSON.parse((await read(`${config.nodeUrl}${RELEASE_PATH}`, options, 64 * 1024)).toString())));
  if (initialSha && !await exists(join(dependencies.state ?? STATE, 'current')) && release.sha !== initialSha) {
    throw new PassthroughFailure('initial_pin_changed', 'Initial production pin changed; download a fresh provision bundle');
  }
  const artifact = await failureAt('artifact_failed', () => read(`${config.nodeUrl}${release.artifactPath}`, options, release.bytes));
  dependencies.checkContinue?.();
  return promote(config, release, artifact, dependencies);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  try {
    if (process.getuid?.() !== 0 || process.argv.length !== 2) throw new PassthroughFailure('root_required', 'Root required');
    await Promise.all([STATE, UNITS, '/etc/imajin/agent-passthrough.json', fileURLToPath(import.meta.url)]
      .map(path => trustedPath(path)));
    const config = await readConfig('/etc/imajin/agent-passthrough.json');
    console.log(`agent-passthrough: ${await update(config, {
      checkContinue: () => { if (interrupted) throw new PassthroughFailure('update_interrupted'); },
    })}`);
  } catch (error) {
    reportFailure('agent-passthrough update failed', error, 'update_failed');
    process.exitCode = 1;
  }
}

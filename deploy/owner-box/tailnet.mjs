import { Buffer } from 'node:buffer';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createConnection, isIP } from 'node:net';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rmdir, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { runnerEnvironment } from './identity.mjs';
import { tailnetMessage } from './tailnet-contract.mjs';
import { TAILNET_FAILURE } from './access-contract.mjs';

export const TAILSCALE_VERSION = '1.106.5';
const execute = promisify(execFile);
const RUNTIME = '/run/imajin-runner';
const FAILURE = TAILNET_FAILURE;

/** Observes a local SSH banner, never owner-to-box network permission. */
export function sshListening(host, port = 22) {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    let banner = '';
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(2000, () => done(false));
    socket.on('error', () => done(false));
    socket.on('data', chunk => {
      banner += chunk.toString('utf8');
      if (banner.includes('\n') || banner.length > 255) done(banner.startsWith('SSH-2.0-'));
    });
    socket.on('end', () => done(false));
  });
}

export async function withTmpfsKey(authKey, action, runtime = RUNTIME) {
  const directory = await lstat(runtime);
  const filesystem = await statfs(runtime);
  if (!directory.isDirectory() || directory.uid !== process.getuid()
    || (directory.mode & 0o777) !== 0o700 || filesystem.type !== 0x01021994) throw new Error(FAILURE);
  const path = await mkdtemp(join(runtime, 'tailnet-'));
  const keyPath = join(path, 'auth');
  try {
    const file = await open(keyPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    const bytes = Buffer.from(authKey, 'utf8');
    try { await file.writeFile(bytes); } finally { bytes.fill(0); await file.close(); }
    return await action(keyPath);
  } finally {
    await unlink(keyPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(path);
  }
}

function localObservation(status, selected) {
  const joined = status.BackendState === 'Running' && status.Self?.Online === true
    && status.CurrentTailnet?.Name === selected.tailnet;
  const tagApplied = Array.isArray(status.Self?.Tags) && status.Self.Tags.includes(selected.tag);
  const ips = status.Self?.TailscaleIPs;
  if (!joined || !tagApplied || !Array.isArray(ips) || !ips.length || ips.some(ip => !isIP(ip))) throw new Error(FAILURE);
  return { status: 'ok', joined, tagApplied, tailnet: selected.tailnet,
    ips, dnsName: status.Self.DNSName || null };
}

/** No reset, re-auth, policy/API credentials, inherited environment or logs. */
export async function ensureTailnet(config, selected, credential, {
  exec = execute, keyFile = withTmpfsKey, probeSsh = sshListening,
} = {}) {
  const options = { env: runnerEnvironment(config.stateDir), timeout: 45_000, maxBuffer: 64 * 1024 };
  const cli = args => exec('/usr/bin/tailscale', args, options);
  try {
    const version = await cli(['version']);
    if (version.stdout.trim().split(/\s/)[0] !== TAILSCALE_VERSION) throw new Error(FAILURE);
    let status = JSON.parse((await cli(['status', '--json'])).stdout);
    // Stopped, expired and foreign machines must never be silently re-authenticated.
    if (status.BackendState === 'NeedsLogin') {
      if (status.Self?.ID || status.Self?.TailscaleIPs?.length) throw new Error(FAILURE);
      if (!credential || credential.configId !== selected.configId
        || credential.ownerDid !== selected.ownerDid || credential.instanceId !== config.instanceId
        || credential.tailnet !== selected.tailnet || credential.tag !== selected.tag
        || !/^tskey-auth-[a-zA-Z0-9-]{10,250}$/.test(credential.authKey)) throw new Error(FAILURE);
      await keyFile(credential.authKey, path => cli([
        'up', `--auth-key=file:${path}`, `--advertise-tags=${selected.tag}`, '--timeout=30s',
      ]));
      status = JSON.parse((await cli(['status', '--json'])).stdout);
    }
    const observation = localObservation(status, selected);
    const listening = await Promise.all(observation.ips.map(ip => probeSsh(ip)));
    return { ...observation, sshdListening: listening.some(Boolean) };
  } catch { throw new Error(FAILURE); }
}

export async function reportTailnet(config, selected, identity, transport, joinTailnet = ensureTailnet) {
  let observation;
  try {
    observation = await joinTailnet(config, selected, identity.tailnet);
  } catch {
    observation = { status: 'failed', joined: false, tagApplied: false, tailnet: null,
      ips: [], dnsName: null, sshdListening: false };
  } finally { delete identity.tailnet; }
  const input = { instanceId: config.instanceId, configId: selected.configId, ...observation,
    at: new Date().toISOString(), nonce: randomBytes(16).toString('hex') };
  const response = await transport(`${config.kernelOrigin}/auth/api/agents/instances/${config.instanceId}/tailnet/report`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    signal: globalThis.AbortSignal.timeout(15_000),
    body: JSON.stringify({ ...input, signature: identity.signer.sign(tailnetMessage(input)) }),
  });
  if (!response.ok || observation.status !== 'ok') throw new Error(FAILURE);
  const acknowledgement = await response.json();
  return { ownerSshReachable: acknowledgement.ownerSshReachable === true };
}

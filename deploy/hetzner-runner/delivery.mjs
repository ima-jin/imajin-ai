import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, unlink, rmdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';

const execute = promisify(execFile);
const ROOT = '/run/imajin-hetzner-runner';
const commands = new Set(['guest', 'claim', 'claimed', 'grant', 'ready']);

/** Only public bundle bytes, claim public proofs and grant identifiers use SSH. */
export function sshChannel(directory, server, command, input, run = execFile) {
  if (!commands.has(command) || isIP(server.public_net?.ipv4?.ip) !== 4
    || !/^imajin-hz-[a-f0-9]{16}-[a-f0-9]{16}$/.test(server.name)) throw new Error('Invalid bootstrap channel selector');
  return new Promise((resolve, reject) => {
    const child = run('/usr/bin/ssh', [
      '-F', '/dev/null', '-i', join(directory, 'key'), '-o', 'IdentitiesOnly=yes',
      '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(directory, 'known_hosts')}`,
      '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `HostKeyAlias=${server.name}`,
      '--', `imajin-ci@${server.public_net.ipv4.ip}`, command,
    ], { env: { PATH: '/usr/bin:/bin', HOME: directory }, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
    (error, stdout) => error ? reject(new Error('VM bootstrap channel unavailable')) : resolve(stdout));
    child.stdin.on('error', () => reject(new Error('VM bootstrap channel unavailable')));
    child.stdin.end(input);
  });
}

export function createDelivery(config, { kernel, github, cloud, audit, channel = sshChannel,
  run = execute, read = readFile, now = Date.now, sleep = pause,
  scratch = { mkdtemp, statfs, unlink, rmdir } } = {}) {
  let directory;
  let guestCode;
  let sshPublicKey;
  const instances = new Map();
  const event = (type, value) => audit.append({ event: type, at: now(), ownerDid: config.ownerDid, ...value });
  const wait = async (action, deadline) => {
    while (now() < deadline) {
      try { return await action(); } catch { await sleep(2000); }
    }
    throw new Error('VM bootstrap deadline exceeded');
  };
  return {
    authorize: () => kernel.authorize(),
    async assertReady() {
      if (!/^[a-f0-9]{40}$/.test(config.sourceRef)) throw new Error('Pinned controller source required');
      guestCode = await read(new globalThis.URL('./dist/guest.mjs', import.meta.url), 'utf8');
      if (!guestCode || guestCode.length > 2 * 1024 * 1024) throw new Error('Guest bundle unavailable');
      // Refuse cloud spend unless persistent deletion supervision is already installed.
      await run('/usr/bin/systemctl', ['is-active', '--quiet', 'imajin-hetzner-reap.timer']);
      if ((await scratch.statfs(ROOT)).type !== 0x01021994) throw new Error('Controller ephemeral key directory must use tmpfs');
      directory = await scratch.mkdtemp(join(ROOT, 'bootstrap-'));
      await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'imajin-ci', '-f', join(directory, 'key')]);
      sshPublicKey = (await read(join(directory, 'key.pub'), 'utf8')).trim();
      await kernel.authorize();
    },
    archive: () => github.archive(),
    async prepare(name) {
      const instance = await kernel.prepare(name);
      instances.set(name, instance);
      await event('principal.prepared', { name, ...instance });
      return { ...instance, sshPublicKey, authServiceUrl: config.authServiceUrl, bootSeconds: config.bootSeconds };
    },
    async grant({ server, name, value, expiresAt }) {
      const instance = instances.get(name);
      const until = Math.min(expiresAt, now() + config.bootSeconds * 1000);
      const attempt = action => wait(action, until);
      const liveServer = await attempt(async () => {
        const allocated = await cloud.get(server.id);
        if (isIP(allocated.public_net?.ipv4?.ip) !== 4) throw new Error('VM address pending');
        return allocated;
      });
      // Pin by fresh provider allocation and instance-specific known_hosts; never reuse TOFU across VMs.
      if (liveServer.id !== server.id || liveServer.name !== name) throw new Error('VM allocation changed');
      await attempt(() => channel(directory, liveServer, 'guest', guestCode));
      const claim = await attempt(async () => JSON.parse(await channel(directory, liveServer, 'claim')));
      const recipientDid = await kernel.approve(instance.instanceId, claim);
      await attempt(async () => {
        const result = JSON.parse(await channel(directory, liveServer, 'claimed'));
        if (result.did !== recipientDid || result.instanceId !== instance.instanceId) throw new Error('Foreign box consumption');
      });
      const grant = await kernel.grant({ name, value, recipientDid, expiresAt });
      await event('principal.granted', { name, ...instance, field: grant.field });
      await channel(directory, liveServer, 'grant', JSON.stringify({ ...grant, instanceId: instance.instanceId }));
      await attempt(() => channel(directory, liveServer, 'ready'));
    },
    async reconcile(liveNames) {
      const events = await audit.read();
      const prepared = events.filter(item => item.event === 'principal.prepared'
        && item.ownerDid === config.ownerDid && item.name.startsWith(config.prefix) && !liveNames.includes(item.name));
      for (const item of prepared) {
        if (events.some(entry => entry.event === 'principal.retired' && entry.name === item.name)) continue;
        const grant = events.find(entry => entry.name === item.name && entry.event === 'principal.granted');
        await kernel.retire({ instanceId: item.instanceId, field: grant?.field });
        await event('principal.retired', { name: item.name, instanceId: item.instanceId });
      }
    },
    async close() {
      if (!directory) return;
      // These are generated short-lived SSH credentials, not retained application history.
      for (const file of ['key', 'key.pub', 'known_hosts', 'known_hosts.old']) {
        await scratch.unlink(join(directory, file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      await scratch.rmdir(directory);
      directory = undefined;
    },
  };
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { kernelClient } from '../../deploy/hetzner-runner/kernel.mjs';
import { createDelivery, sshChannel } from '../../deploy/hetzner-runner/delivery.mjs';
import { guest } from '../../deploy/hetzner-runner/guest.mjs';
import { consumeJit } from '../../deploy/hetzner-runner/consumer.mjs';
import { controller } from '../../deploy/hetzner-runner/lifecycle.mjs';
import { renderCloudInit } from '../../deploy/hetzner-runner/cloud-init.mjs';
import { parse } from 'yaml';
import { fixture, archive } from './fixtures/hetzner-runner.mjs';
import { protocol } from './fixtures/hetzner-protocol.mjs';

afterEach(() => vi.unstubAllGlobals());
function scratch() {
  return { statfs: vi.fn(async () => ({ type: 0x01021994 })), mkdtemp: vi.fn(async () => '/run/mock'),
    unlink: vi.fn(async () => {}), rmdir: vi.fn(async () => {}) };
}
const publicKey = () => `ssh-ed25519 ${randomBytes(48).toString('base64')} imajin-ci`;

describe('real protocol with mocked network and VM', () => {
  it('one up claims the box, signs vault import, fetches and acks JIT, then reaps and retires it', async () => {
    const f = fixture(); f.config.sourceRef = randomBytes(20).toString('hex');
    f.advance((Date.now() - f.now()) / 1000);
    const p = protocol(f.config); vi.stubGlobal('fetch', p.transport);
    const kernel = await kernelClient(f.config, p.identity, p.wire, p.transport);
    const files = new Map(); const jobs = vi.fn(async () => {});
    const read = async path => {
      if (!files.has(path)) throw Object.assign(new Error('pending'), { code: 'ENOENT' });
      return files.get(path);
    };
    let guestTask;
    let polls = 0;
    const sleep = async () => {
      if (++polls > 50) throw new Error('Mock bootstrap stalled');
      await p.sleep();
    };
    const channel = vi.fn(async (_directory, server, command, input) => {
      if (command === 'guest') {
        guestTask ??= guest({ instanceId: 'inst_ci', authServiceUrl: f.config.authServiceUrl, bootSeconds: f.config.bootSeconds }, {
          transport: p.transport, pause: sleep, read, publish: async (path, value) => { files.set(path, value); },
          remove: async path => { files.delete(path); },
          consume: (params, load) => consumeJit(params, load, jobs),
        });
        guestTask.catch(() => {});
        return '';
      }
      if (command === 'grant') { files.set('/run/imajin-ci/grant.json', input); return ''; }
      if (command === 'ready') return read('/run/imajin-ci/fetched.json');
      return read(`/run/imajin-ci/${command === 'claim' ? 'claim-public' : 'claimed'}.json`);
    });
    f.cloud.get = vi.fn(async () => ({ ...f.servers[0], public_net: { ipv4: { ip: '192.0.2.1' } } }));
    f.github.archive = async () => archive();
    const delivery = createDelivery(f.config, { kernel, github: f.github, cloud: f.cloud, audit: f.audit,
      channel, run: vi.fn(), read: async path => String(path).endsWith('key.pub') ? publicKey() : 'public compiled guest',
      scratch: scratch(), sleep });
    const instance = controller(f.config, { ...f, delivery });
    const up = await instance.up();
    await guestTask;
    await p.sleep();
    expect(up.created).toHaveLength(1); expect(jobs).toHaveBeenCalledOnce();
    expect(p.state.claimed).toBe(true);
    expect(p.state.grant.consumerDid).toBe(p.state.claim.recipient.did);
    expect(p.state.ack).toHaveLength(1); expect(p.state.ack[0].outcome).toBe('used');
    expect(JSON.stringify(f.cloud.create.mock.calls)).not.toContain(p.identity.privateKey);
    expect(JSON.stringify(channel.mock.calls)).not.toContain(p.state.grant.secret);
    expect(JSON.stringify(f.events)).not.toContain(p.state.grant.secret);
    await instance.reap(); f.advance(1000); await instance.reap();
    expect(f.servers).toHaveLength(0); expect(f.runners).toHaveLength(0);
    expect(p.state.retired).toBe(true); expect(p.state.revoked).toBe(true);
    expect(f.events.some(event => event.event === 'principal.retired')).toBe(true);
    await delivery.close();
  });
  it.each(['personal', 'foreign-org', 'removed-owner'])('does not fall back after %s authorization refusal', async () => {
    const f = fixture(); const p = protocol(f.config);
    const transport = vi.fn(async () => new Response('{}', { status: 403 }));
    const kernel = await kernelClient(f.config, p.identity, { ...p.wire, authenticateBootstrapIdentity: async () => randomBytes(8).toString('hex') }, transport);
    await expect(kernel.authorize()).rejects.toThrow('refused');
    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0][1].headers['X-Acting-As']).toBe(f.config.ownerDid);
  });
  it('refuses foreign and invalid recipient proofs without approving', async () => {
    const f = fixture(); const p = protocol(f.config); vi.stubGlobal('fetch', p.transport);
    const kernel = await kernelClient(f.config, p.identity, p.wire, p.transport);
    await expect(kernel.approve('inst_ci', { instanceId: 'inst_other' })).rejects.toThrow('Invalid VM');
    await expect(kernel.approve('inst_ci', { instanceId: 'inst_ci', claimId: `bclaim_${randomBytes(16).toString('hex')}`,
      code: 'ABCDEF123456', boxPublicKey: randomBytes(32).toString('hex'), recipient: {} })).rejects.toThrow('Invalid VM');
    expect(p.state.approved).toBe(false);
  });
  it.each(['ownerDid', 'consumerDid', 'purpose', 'expiresAt', 'label', 'fingerprint'])('refuses an import whose %s binding changed', async field => {
    const f = fixture(); const p = protocol(f.config); vi.stubGlobal('fetch', p.transport);
    const transport = async (...args) => {
      const response = await p.transport(...args);
      if (args[0].includes('/jin/api/operator-approvals?')) {
        const data = await response.json(); data.approvals[0].detail[field] = 'different';
        return new Response(JSON.stringify(data));
      }
      return response;
    };
    const kernel = await kernelClient(f.config, p.identity, p.wire, transport);
    await expect(kernel.grant({ name: 'test', value: randomBytes(24).toString('hex'), recipientDid: 'did:imajin:box', expiresAt: Date.now() + 60000 })).rejects.toThrow('binding mismatch');
    expect(p.requests.some(request => request.path.endsWith('/decision'))).toBe(false);
  });
});

describe('retirement and channel boundaries', () => {
  it('never retires another owner’s entries from a shared operator journal', async () => {
    const f = fixture();
    const retire = vi.fn();
    f.events.push({ event: 'principal.prepared', name: 'foreign', instanceId: 'inst_other', ownerDid: 'did:imajin:other' });
    await createDelivery(f.config, { kernel: { retire }, audit: f.audit }).reconcile([]);
    expect(retire).not.toHaveBeenCalled();
  });
  it('validates all retirement selectors before mutation', async () => {
    const f = fixture(); const p = protocol(f.config); vi.stubGlobal('fetch', p.transport);
    const kernel = await kernelClient(f.config, p.identity, p.wire, p.transport);
    await expect(kernel.retire({ instanceId: '../foreign', field: 'vault-imported-key:vimport_ci' })).rejects.toThrow('Invalid instance');
    await expect(kernel.retire({ instanceId: 'inst_ci', field: 'agent-key:foreign' })).rejects.toThrow('Invalid JIT field');
    expect(p.state.retired).toBe(false); expect(p.state.revoked).not.toBe(true);
  });
  it.each([{ sshPublicKey: 'not-an-ssh-key', instanceId: 'inst_ci' },
    { sshPublicKey: publicKey(), instanceId: '../foreign' }])('refuses invalid public bootstrap %j', boot => {
    expect(() => renderCloudInit(fixture().config, archive(), boot)).toThrow();
  });
  it.each([
    { name: 'invalid', public_net: { ipv4: { ip: '192.0.2.1' } } },
    { name: `imajin-hz-${'a'.repeat(16)}-${'b'.repeat(16)}`, public_net: { ipv4: { ip: 'host;command' } } },
  ])('refuses an invalid SSH target', server => {
    expect(() => sshChannel('/run/mock', server, 'claim')).toThrow();
  });
});

describe('public bootstrap and pre-spend safety', () => {
  it('renders valid complete cloud-init below the provider 32KiB limit and no credentials', () => {
    const f = fixture();
    const content = renderCloudInit(f.config, archive(), {
      sshPublicKey: publicKey(), instanceId: 'inst_ci', authServiceUrl: f.config.authServiceUrl, bootSeconds: 900,
    });
    const yaml = parse(content);
    expect(yaml.groups).toContain('docker');
    expect(Buffer.byteLength(content)).toBeLessThan(32768);
    const files = yaml.write_files.map(item => ({ ...item,
      decoded: item.encoding === 'b64' ? Buffer.from(item.content, 'base64').toString() : item.content }));
    expect(files.find(item => item.path.endsWith('imajin-ci.service')).decoded).toContain('User=imajin-ci');
    expect(files.find(item => item.path.endsWith('ci-node.sh')).decoded).toContain('sha256sum --check');
    expect(files.find(item => item.path.endsWith('ci-channel')).decoded).toContain('SSH_ORIGINAL_COMMAND');
    expect(yaml.users[0].ssh_authorized_keys[0]).toContain('restrict,command=');
    expect(JSON.stringify(files)).not.toMatch(/HETZNER_TOKEN|GITHUB_APP_KEY|BEGIN.*PRIVATE KEY/);
  });
  it.each(['unpinned', 'timer', 'disk', 'bundle'])('refuses %s bootstrap prerequisites', async reason => {
    const f = fixture(); f.config.sourceRef = randomBytes(20).toString('hex');
    const fs = scratch();
    const run = vi.fn(async () => {});
    const read = vi.fn(async () => 'public guest');
    if (reason === 'unpinned') f.config.sourceRef = 'main';
    if (reason === 'timer') run.mockRejectedValue(new Error('inactive'));
    if (reason === 'disk') fs.statfs.mockResolvedValue({ type: 0 });
    if (reason === 'bundle') read.mockResolvedValue('');
    const delivery = createDelivery(f.config, { kernel: { authorize: vi.fn() }, scratch: fs, run, read });
    await expect(delivery.assertReady()).rejects.toThrow();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
  });
  it('passes no secret argv, inherited SSH config or shell to its restricted channel', async () => {
    const stdin = new EventEmitter(); stdin.end = vi.fn();
    const run = vi.fn((_command, _args, _options, callback) => {
      queueMicrotask(() => callback(null, '{}'));
      return { stdin };
    });
    const result = await sshChannel('/run/mock', {
      name: `imajin-hz-${'a'.repeat(16)}-${'b'.repeat(16)}`, public_net: { ipv4: { ip: '192.0.2.1' } },
    }, 'claim', undefined, run);
    expect(result).toBe('{}');
    expect(run.mock.calls[0][0]).toBe('/usr/bin/ssh');
    expect(run.mock.calls[0][1]).toContain('StrictHostKeyChecking=accept-new');
    expect(run.mock.calls[0][2].env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/run/mock' });
    expect(() => sshChannel('/run/mock', {}, 'exec')).toThrow();
  });
});

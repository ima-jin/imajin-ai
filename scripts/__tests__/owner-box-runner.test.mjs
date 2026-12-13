import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, stat, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parse } from 'yaml';
import { crypto } from '../../packages/auth/src/index';
import { deriveXKeypairFromEd25519, sealSecret, wrapFieldKey } from '../../packages/vault-core/src/index';
import { runClaim, openDelivery, validateConfig, writePrivateFile } from '../../deploy/owner-box/runner.mjs';
import { publicKeyDid, openClawStore, keypairReference } from '../../deploy/owner-box/identity.mjs';
import { memoryStore } from './fixtures/owner-box-store.mjs';
import { renderCloudInit } from '../../deploy/owner-box/cloud-init.mjs';
import { runInstall } from '../../deploy/owner-box/install.mjs';

const origin = 'https://kernel.test';
const instanceId = 'inst_runner';
const code = 'ABCDEF123456';
async function config() {
  const stateDir = await mkdtemp(join(tmpdir(), 'box-claim-'));
  return { kernelOrigin: origin, instanceId, stateDir };
}
function delivery(boxPublicKey, agent = crypto.generateKeypair()) {
  const sender = deriveXKeypairFromEd25519(crypto.generateKeypair().privateKey, 'runner-test');
  const fieldKey = randomBytes(32);
  return { instanceId, agentDid: publicKeyDid(agent.publicKey), publicKey: agent.publicKey,
    sealed: sealSecret(agent.privateKey, fieldKey), wrappedKey: wrapFieldKey(fieldKey, boxPublicKey, sender.privateKey),
    senderPublicKey: sender.publicKey };
}
let store;
beforeEach(() => {
  store = memoryStore();
  for (const method of ['prepare', 'write', 'resolve']) vi.spyOn(openClawStore, method).mockImplementation(store[method]);
});
afterEach(() => vi.restoreAllMocks());

it('cloud-init installs a non-root hardened runner and contains only public configuration and source', () => {
  const rendered = renderCloudInit(origin, instanceId);
  const yaml = parse(rendered);
  expect(yaml.write_files.find(file => file.path.endsWith('/access-contract.mjs'))?.content)
    .toContain('export function validateAccessObservation');
  expect(yaml.packages).toContain('curl');
  expect(yaml.runcmd[0]).toEqual(['sh', '/usr/local/lib/imajin/bootstrap-runtime.sh']);
  const bootstrap = yaml.write_files.find(file => file.path.endsWith('bootstrap-runtime.sh')).content;
  expect(bootstrap).toContain('node-v24.16.0');
  expect(bootstrap).toContain('openclaw@2026.12.1');
  expect(bootstrap).toContain('sha256sum --check --status');
  expect(yaml.packages).toContain('dbus-user-session');
  expect(yaml.runcmd).toContainEqual(['loginctl', 'enable-linger', 'imajin-runner']);
  expect(yaml.runcmd).toContainEqual(['sh', '-c', 'systemctl start user@$(id -u imajin-runner).service']);
  expect(yaml.runcmd).toContainEqual(['systemctl', 'enable', '--now', 'imajin-box-install.timer']);
  expect(yaml.users[1]).toMatchObject({ name: 'imajin-runner', system: true, shell: '/usr/sbin/nologin' });
  const service = yaml.write_files.find(file => file.path.endsWith('.service')).content;
  for (const setting of ['User=imajin-runner', 'UMask=0077', 'StateDirectoryMode=0700', 'NoNewPrivileges=true', 'LimitCORE=0']) expect(service).toContain(setting);
  expect(JSON.parse(yaml.write_files.find(file => file.path.endsWith('.json')).content)).toMatchObject({
    kernelOrigin: origin, instanceId,
  });
  expect(yaml.write_files.every(file => file.permissions === '0644')).toBe(true);
  expect(service).not.toContain('privateKey');
  expect(service).toContain('/opt/imajin-node/bin/node');
  expect(yaml.runcmd.at(-1)).toEqual(['systemctl', 'enable', '--now', 'imajin-box-claim.service']);
});

it('issues, prints only the display code, polls and persists only a verified store reference', async () => {
  const cfg = await config();
  const agent = crypto.generateKeypair();
  const token = randomBytes(32).toString('hex');
  const print = vi.fn();
  const sleep = vi.fn();
  let boxPublicKey;
  let polls = 0;
  const transport = vi.fn(async (url, init) => {
    expect(init.redirect).toBe('error');
    const body = JSON.parse(init.body);
    expect(init.body).not.toContain(agent.privateKey);
    if (!url.endsWith('/exchange')) {
      boxPublicKey = body.boxPublicKey;
      return Response.json({ claimId: 'bclaim_fixture', code, agentDid: publicKeyDid(agent.publicKey), exchangeToken: token, expiresAt: Date.now() + 60_000 });
    }
    expect(body).toEqual({ instanceId, claimId: 'bclaim_fixture', exchangeToken: token });
    if (polls++ === 0) return new Response(null, { status: 428 });
    return Response.json(delivery(boxPublicKey, agent));
  });
  const identity = await runClaim(cfg, { transport, print, sleep });
  expect(store.write).toHaveBeenCalledTimes(1);
  expect(await stat(join(cfg.stateDir, 'agent-keypair.json')).catch(() => null)).toBeNull();
  expect(await stat(join(cfg.stateDir, 'claim.json')).catch(() => null)).toBeNull();
  await identity.persist(metadata => writePrivateFile(join(cfg.stateDir, 'identity.json'), metadata));
  expect(JSON.parse(store.values.get(keypairReference(identity.did).id))).toEqual({ ...agent, did: identity.did });
  for (const path of [join(cfg.stateDir, 'identity.json')]) {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(path)).uid).toBe(process.getuid());
  }
  expect((await stat(cfg.stateDir)).mode & 0o777).toBe(0o700);
  expect(JSON.stringify(print.mock.calls)).toContain(code);
  for (const secret of [agent.privateKey, token]) expect(JSON.stringify(print.mock.calls)).not.toContain(secret);
  expect(await stat(join(cfg.stateDir, 'claim.json')).catch(() => null)).toBeNull();
  expect(await readFile(join(cfg.stateDir, 'identity.json'), 'utf8')).not.toContain(agent.privateKey);
  expect(sleep).toHaveBeenCalledWith(5000);
  transport.mockClear();
  await runClaim(cfg, { transport, print, sleep });
  expect(transport).not.toHaveBeenCalled();
});

it('resumes the same pending claim after restart without reissuing or exposing its box private key', async () => {
  const cfg = await config();
  const transport = vi.fn().mockResolvedValueOnce(Response.json({ claimId: 'fixture', code,
    exchangeToken: randomBytes(32).toString('hex'), expiresAt: Date.now() + 60_000 })).mockRejectedValue(new Error('offline'));
  await expect(runClaim(cfg, { transport, print: vi.fn() })).rejects.toThrow();
  const state = JSON.parse(await readFile(join(cfg.stateDir, 'claim.json'), 'utf8'));
  const box = deriveXKeypairFromEd25519(crypto.generateKeypair().privateKey, 'wrong-box');
  const next = vi.fn().mockResolvedValue(Response.json(delivery(box.publicKey)));
  await expect(runClaim(cfg, { transport: next, print: vi.fn() })).rejects.toThrow();
  expect(next.mock.calls[0][0]).toBe(`${origin}/auth/api/agents/box-claims/exchange`);
  expect(next.mock.calls[0][1].body).not.toContain(state.boxPrivateKey);
  expect(await stat(join(cfg.stateDir, 'identity.json')).catch(() => null)).toBeNull();
});

it.each(['poll', 'resolve', 'publication'])('recovers a committed store after %s failure without a second exchange or store write', async failure => {
  const cfg = await config();
  const agent = crypto.generateKeypair();
  let exchanges = 0;
  let boxPublicKey;
  if (failure !== 'poll') vi.mocked(openClawStore.resolve).mockRejectedValueOnce(new Error('unavailable'));
  const transport = vi.fn(async (url, init) => {
    if (!url.endsWith('/exchange')) {
      boxPublicKey = JSON.parse(init.body).boxPublicKey;
      return Response.json({ claimId: 'once', code, agentDid: publicKeyDid(agent.publicKey),
        exchangeToken: randomBytes(32).toString('hex'), expiresAt: Date.now() + 60_000 });
    }
    exchanges++;
    if (exchanges > 1) return new Response(null, { status: 410 });
    return Response.json(delivery(boxPublicKey, agent));
  });
  const identity = await runClaim(cfg, { transport, print: vi.fn() });
  if (failure === 'poll') {
    await expect(runInstall(cfg, { identity, getUid: () => 1000,
      transport: async () => new Response(null, { status: 503 }) })).rejects.toThrow('refused');
  } else {
    await expect(identity.persist(vi.fn())).rejects.toThrow('Sealed runner identity unavailable');
  }
  if (failure === 'publication') {
    await writeFile(join(cfg.stateDir, 'identity.json.pending'), JSON.stringify({
      instanceId, did: identity.did, publicKey: identity.publicKey, keypair: identity.keypair,
    }), { mode: 0o600 });
  }
  const offline = vi.fn();
  const recovered = await runClaim(cfg, { transport: offline, print: vi.fn() });
  expect(recovered.did).toBe(publicKeyDid(agent.publicKey));
  expect(offline).not.toHaveBeenCalled();
  expect(exchanges).toBe(1);
  expect(store.write).toHaveBeenCalledTimes(1);
  expect(await stat(join(cfg.stateDir, 'claim.json')).catch(() => null)).toBeNull();
});

it('rejects a wrong box, changed ciphertext, foreign instance and mismatching identity', () => {
  const box = deriveXKeypairFromEd25519(crypto.generateKeypair().privateKey, 'box');
  const sealed = delivery(box.publicKey);
  expect(openDelivery(sealed, box.privateKey, instanceId, sealed.agentDid).publicKey).toBe(sealed.publicKey);
  expect(() => openDelivery(sealed, box.privateKey, 'inst_foreign', sealed.agentDid)).toThrow();
  expect(() => openDelivery({ ...sealed, publicKey: crypto.generateKeypair().publicKey }, box.privateKey, instanceId, sealed.agentDid)).toThrow();
  expect(() => openDelivery({ ...sealed, agentDid: 'did:imajin:foreign' }, box.privateKey, instanceId, sealed.agentDid)).toThrow();
  expect(() => openDelivery({ ...sealed, sealed: { ...sealed.sealed, encrypted: randomBytes(80).toString('base64') } }, box.privateKey, instanceId, sealed.agentDid)).toThrow();
});

describe('runner refusals', () => {
  it('refuses unavailable store tooling before requesting or consuming a claim', async () => {
    const cfg = await config();
    const transport = vi.fn();
    vi.mocked(openClawStore.prepare).mockRejectedValue(new Error('Sealed runner identity unavailable'));
    await expect(runClaim(cfg, { transport })).rejects.toThrow('Sealed runner identity unavailable');
    expect(transport).not.toHaveBeenCalled();
  });
  it.each([
    { kernelOrigin: 'http://kernel.test' }, { kernelOrigin: 'https://kernel.test/path' },
    { kernelOrigin: 'https://user:pass@kernel.test' }, { instanceId: 'bad' },
    { stateDir: 'relative' }, { stateDir: '/' },
  ])('refuses unsafe public configuration %j', async patch => {
    const cfg = await config();
    expect(() => validateConfig({ ...cfg, ...patch })).toThrow();
  });
  it('never overwrites an existing file or symlink', async () => {
    const cfg = await config();
    const target = join(cfg.stateDir, 'target');
    await writeFile(target, 'untouched');
    await symlink(target, join(cfg.stateDir, 'identity.json'));
    await expect(writePrivateFile(join(cfg.stateDir, 'identity.json'), {})).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('untouched');
    await expect(runClaim(cfg, { transport: vi.fn() })).rejects.toThrow('Unsafe runner file');
  });
  it('refuses unsafe existing permissions instead of trusting a leaked key', async () => {
    const cfg = await config();
    await writeFile(join(cfg.stateDir, 'identity.json'), '{}');
    await chmod(join(cfg.stateDir, 'identity.json'), 0o644);
    await expect(runClaim(cfg)).rejects.toThrow('Unsafe runner file');
  });
  it('refuses a symlink directory', async () => {
    const cfg = await config();
    const dir = `${cfg.stateDir}-link`;
    await symlink(cfg.stateDir, dir);
    await expect(runClaim({ ...cfg, stateDir: dir })).rejects.toThrow();
  });
  it('refuses expired claims and refusal bodies without logging their contents', async () => {
    const cfg = await config();
    const print = vi.fn();
    const token = randomBytes(32).toString('hex');
    const transport = vi.fn().mockResolvedValue(Response.json({ code, exchangeToken: token, expiresAt: Date.now() - 1 }));
    await expect(runClaim(cfg, { transport, print })).rejects.toThrow('Claim expired');
    expect(JSON.stringify(print.mock.calls)).not.toContain(token);
    const fresh = await config();
    await expect(runClaim(fresh, { transport: vi.fn().mockResolvedValue(new Response(token, { status: 503 })), print })).rejects.toThrow('Claim refused');
  });
});

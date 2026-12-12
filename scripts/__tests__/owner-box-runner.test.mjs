import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, stat, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parse } from 'yaml';
import { crypto } from '../../packages/auth/src/index';
import { deriveXKeypairFromEd25519, sealSecret, wrapFieldKey } from '../../packages/vault-core/src/index';
import { runClaim, openDelivery, validateConfig, writePrivateFile } from '../../deploy/owner-box/runner.mjs';
import { renderCloudInit } from '../../deploy/owner-box/cloud-init.mjs';
import { identityPath, publicKeyDid } from '../../deploy/owner-box/identity.mjs';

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
afterEach(() => vi.restoreAllMocks());

it('cloud-init installs a non-root hardened runner and contains only public configuration and source', () => {
  const rendered = renderCloudInit(origin, instanceId);
  const yaml = parse(rendered);
  expect(yaml.packages).toContain('curl');
  expect(yaml.runcmd[0]).toEqual(['sh', '/usr/local/lib/imajin/bootstrap-runtime.sh']);
  const bootstrap = yaml.write_files.find(file => file.path.endsWith('bootstrap-runtime.sh')).content;
  expect(bootstrap).toContain('openclaw@2026.11.6');
  expect(bootstrap).toContain('sha256sum --check --status');
  expect(yaml.packages).toContain('dbus-user-session');
  expect(yaml.runcmd).toContainEqual(['loginctl', 'enable-linger', 'imajin-runner']);
  expect(yaml.runcmd).toContainEqual(['sh', '-c', 'systemctl start user@$(id -u imajin-runner).service']);
  expect(yaml.runcmd).toContainEqual(['systemctl', 'enable', '--now', 'imajin-box-install.timer']);
  expect(yaml.users[1]).toMatchObject({ name: 'imajin-runner', system: true, shell: '/usr/sbin/nologin' });
  const service = yaml.write_files.find(file => file.path.endsWith('.service')).content;
  expect(service).toContain('/opt/imajin-node/bin/node');
  for (const setting of ['User=imajin-runner', 'UMask=0077', 'StateDirectoryMode=0700', 'NoNewPrivileges=true', 'LimitCORE=0']) expect(service).toContain(setting);
  expect(JSON.parse(yaml.write_files.find(file => file.path.endsWith('.json')).content)).toMatchObject({
    kernelOrigin: origin, instanceId, stateDir: '/var/lib/imajin-runner',
  });
  expect(yaml.write_files.every(file => file.permissions === '0644')).toBe(true);
  expect(service).not.toContain('privateKey');
  expect(yaml.runcmd.at(-1)).toEqual(['systemctl', 'enable', '--now', 'imajin-box-claim.service']);
});

it('issues, prints only the display code, polls and decrypts the claimed identity only in memory', async () => {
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
  expect(identity).toEqual({ ...agent, did: publicKeyDid(agent.publicKey) });
  for (const path of [join(cfg.stateDir, 'claim.json')]) {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(path)).uid).toBe(process.getuid());
  }
  expect((await stat(cfg.stateDir)).mode & 0o777).toBe(0o700);
  expect(JSON.stringify(print.mock.calls)).toContain(code);
  for (const secret of [agent.privateKey, token]) expect(JSON.stringify(print.mock.calls)).not.toContain(secret);
  expect(await readFile(join(cfg.stateDir, 'claim.json'), 'utf8')).not.toContain(agent.privateKey);
  expect(await stat(join(cfg.stateDir, 'agent-keypair.json')).catch(() => null)).toBeNull();
  expect(sleep).toHaveBeenCalledWith(5000);
  transport.mockClear();
  await writePrivateFile(identityPath(cfg), { publicKey: agent.publicKey });
  const loadIdentity = vi.fn(async () => identity);
  expect(await runClaim(cfg, { transport, print, sleep, loadIdentity })).toEqual(identity);
  expect(loadIdentity).toHaveBeenCalled();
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
  expect(await stat(identityPath(cfg)).catch(() => null)).toBeNull();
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
  it.each([
    { kernelOrigin: 'http://kernel.test' }, { kernelOrigin: 'https://kernel.test/path' },
    { kernelOrigin: 'https://user:pass@kernel.test' }, { instanceId: 'bad' },
    { stateDir: 'relative' }, { keypairPath: '/tmp/outside/keypair' },
  ])('refuses unsafe public configuration %j', async patch => {
    const cfg = await config();
    expect(() => validateConfig({ ...cfg, ...patch })).toThrow();
  });
  it('never overwrites an existing file or symlink', async () => {
    const cfg = await config();
    const target = join(cfg.stateDir, 'target');
    await writeFile(target, 'untouched');
    await symlink(target, identityPath(cfg));
    await expect(writePrivateFile(identityPath(cfg), {})).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('untouched');
    await expect(runClaim(cfg, { transport: vi.fn() })).rejects.toThrow('Unsafe runner file');
  });
  it('refuses unsafe existing permissions instead of trusting a leaked key', async () => {
    const cfg = await config();
    await writeFile(identityPath(cfg), '{}');
    await chmod(identityPath(cfg), 0o644);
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

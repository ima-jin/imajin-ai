import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, symlink, stat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { runInstall, fetchTemplate, validateSteps } from '../../deploy/owner-box/install.mjs';
import { installMessage, parseTemplate } from '../../deploy/owner-box/install-contract.mjs';
import { writePrivateFile } from '../../deploy/owner-box/runner.mjs';
import { identityPath, identitySigner, keypairReference, publicKeyDid, runtimeEnvironment, sealIdentity } from '../../deploy/owner-box/identity.mjs';

const origin = 'https://kernel.test';
const sha = 'a'.repeat(40);
const template = `ima-jin/template@${sha}:staff`;
async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), 'box-install-'));
  const cfg = { stateDir, kernelOrigin: origin, instanceId: 'inst_install' };
  const keys = generateKeyPairSync('ed25519');
  const identity = {
    privateKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'),
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
  };
  identity.did = publicKeyDid(identity.publicKey);
  const signer = identitySigner(identity);
  const keypair = keypairReference(identity.did);
  let stored;
  const seal = vi.fn((config, pair) => sealIdentity(config, pair, {
    write: async (_ref, value) => { stored = structuredClone(value); },
    resolve: async () => stored,
  }));
  const checkout = await mkdtemp(join(stateDir, 'fixture-'));
  await writeFile(join(checkout, 'install.json'), JSON.stringify({ version: 1, steps: [{ name: 'runtime' }, { name: 'health' }] }));
  await writeFile(join(checkout, 'install'), '#!/bin/sh\nset -eu\nprintf "%s\\n" "$1" >> "$HOME/executed"\n');
  const selected = { template, requestId: 'initial', instanceId: cfg.instanceId,
    agentDid: identity.did, publicKey: signer.publicKey,
    ownerDid: 'did:imajin:business', harness: 'openclaw', files: [{ relativePath: 'openclaw/USER.md', content: 'owner' }] };
  const reports = [];
  const transport = vi.fn(async (url, init) => {
    expect(init.redirect).toBe('error');
    const body = JSON.parse(init.body);
    expect(verify(null, Buffer.from(installMessage(body)), keys.publicKey, Buffer.from(body.signature, 'hex'))).toBe(true);
    if (body.status === 'poll') return Response.json(selected);
    reports.push(body);
    return Response.json({ accepted: true });
  });
  const fetchSource = vi.fn(async () => ({ checkout, directory: checkout }));
  return { cfg, identity, seal, signer, keypair, selected, reports, transport, fetchSource, checkout, getUid: () => 1000 };
}
afterEach(() => vi.restoreAllMocks());

it('executes named template steps, signs every phase, preserves the sole key, and no-ops the same selection', async () => {
  const f = await fixture();
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  expect(await readFile(join(f.cfg.stateDir, 'executed'), 'utf8')).toBe('runtime\nhealth\n');
  expect(f.reports.map(item => `${item.step}:${item.status}`)).toEqual([
    'fetch:started', 'fetch:ok', 'render:started', 'render:ok',
    'runtime:started', 'runtime:ok', 'health:started', 'health:ok', 'install:deployed',
  ]);
  const marker = join(f.cfg.stateDir, 'installed.json');
  const before = await stat(marker);
  f.fetchSource.mockClear();
  f.reports.length = 0;
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: false });
  expect(f.fetchSource).not.toHaveBeenCalled();
  expect(f.reports).toEqual([]);
  expect((await stat(marker)).mtimeMs).toBe(before.mtimeMs);
  expect((await stat(marker)).mode & 0o777).toBe(0o600);
  expect(f.seal).toHaveBeenCalledTimes(1);
  const metadata = await readFile(identityPath(f.cfg), 'utf8');
  expect(metadata).not.toContain(f.identity.privateKey);
  expect(JSON.parse(metadata).keypair).toEqual(f.keypair);
  f.selected.template = template.replace(sha, 'b'.repeat(40));
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  f.selected.requestId = 'att_redeploy';
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  expect(await readFile(join(f.cfg.stateDir, 'executed'), 'utf8')).toBe('runtime\nhealth\n'.repeat(3));
});

it.each(['store', 'exec'])('removes retired renderer fields and passes a %s reference unchanged', async source => {
  const f = await fixture();
  if (source === 'exec') {
    f.keypair = { source, provider: 'imajin-vault', id: 'owner-box-identity' };
    f.seal.mockResolvedValue({ did: f.identity.did, publicKey: f.identity.publicKey, keypair: f.keypair });
  }
  f.selected.files.push({ relativePath: 'openclaw/openclaw.json', content: JSON.stringify({
    plugins: { entries: { imajin: { config: { keypairPath: '/retired/path',
      agents: { main: { did: f.identity.did, keypair: { source: 'file', id: '/retired/path' } } } } } } },
  }) }, { relativePath: 'openclaw/SETUP.md', content: 'retired keypairPath manual instructions' });
  const exec = vi.fn(async () => ({}));
  await runInstall(f.cfg, { ...f, exec });
  const rendered = exec.mock.calls[0][2].env.IMAJIN_RENDERED_DIR;
  const config = await readFile(join(rendered, 'openclaw/openclaw.json'), 'utf8');
  expect(config).not.toContain('keypairPath');
  expect(JSON.parse(config).plugins.entries.imajin.config.agents.main.keypair).toEqual(f.keypair);
  expect(JSON.parse(await readFile(join(rendered, 'instance.json'), 'utf8')).keypair).toEqual(f.keypair);
  expect(await readFile(join(rendered, 'openclaw/SETUP.md'), 'utf8')).not.toContain('keypairPath');
});

it('resolves the existing stored identity for polling after restart instead of re-sealing', async () => {
  const f = await fixture();
  await writePrivateFile(identityPath(f.cfg), { did: f.identity.did, publicKey: f.identity.publicKey, keypair: f.keypair });
  const loadIdentity = vi.fn(async () => f.identity);
  await runInstall(f.cfg, { ...f, identity: undefined, loadIdentity });
  expect(loadIdentity).toHaveBeenCalledWith(f.cfg);
  expect(f.seal).not.toHaveBeenCalled();
});

it('fetches only the instance repo at the exact SHA, through the kernel proxy without credential argv', async () => {
  const f = await fixture();
  const token = randomBytes(32).toString('hex');
  const transport = vi.fn(async (url, init) => {
    expect(url).toBe(`${origin}/auth/api/apps/token`);
    const body = JSON.parse(init.body);
    expect(body.appDid).toBe(f.selected.agentDid);
    return Response.json({ token });
  });
  const exec = vi.fn(async (_command, args) => ({ stdout: args.includes('rev-parse') ? `${sha}\n` : '' }));
  await fetchTemplate(f.cfg, f.selected, f.signer, transport, exec);
  const fetch = exec.mock.calls.find(call => call[1].includes('fetch'));
  expect(fetch[1].slice(-2)).toEqual([`${origin}/github/git/ima-jin/template.git`, sha]);
  expect(JSON.stringify(exec.mock.calls.map(call => call.slice(0, 2)))).not.toContain(token);
  expect(fetch[2].env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${token}`);
  expect(fetch[2].env.GIT_CONFIG_VALUE_1).toContain(f.selected.ownerDid);
  expect(fetch[2].env.GIT_CONFIG_VALUE_2).toBe('false');
  exec.mockImplementation(async () => ({ stdout: 'b'.repeat(40) }));
  await expect(fetchTemplate(f.cfg, f.selected, f.signer, transport, exec)).rejects.toThrow('ref mismatch');
  await expect(fetchTemplate(f.cfg, f.selected, f.signer,
    vi.fn(async () => new Response(null, { status: 403 })), exec)).rejects.toThrow('refused');
});

it.each(['fetch', 'script', 'signature', 'manifest', 'escape', 'envelope', 'store'])('fails closed on %s errors with a signed failure and no installed marker', async failure => {
  const f = await fixture();
  if (failure === 'fetch') f.fetchSource.mockRejectedValue(new Error('private upstream diagnostics'));
  if (failure === 'script') await writeFile(join(f.checkout, 'install'), 'exit 1\n');
  if (failure === 'manifest') await writeFile(join(f.checkout, 'install.json'), '{}');
  if (failure === 'escape') {
    const outside = join(f.cfg.stateDir, 'outside');
    await writeFile(outside, '{}');
    // Followed symlinks may not escape the fetched code tree.
    await rename(join(f.checkout, 'install'), join(f.checkout, 'install.saved'));
    await symlink(outside, join(f.checkout, 'install'));
  }
  if (failure === 'envelope') f.selected.files[0].relativePath = 'openclaw/../../outside';
  if (failure === 'store') f.seal.mockRejectedValue(new Error(f.identity.privateKey));
  if (failure === 'signature') {
    const transport = f.transport;
    f.transport = vi.fn(async (url, init) => JSON.parse(init.body).status === 'ok'
      ? new Response(null, { status: 403 }) : transport(url, init));
  }
  await expect(runInstall(f.cfg, f)).rejects.toThrow('Template install failed');
  expect(f.reports.at(-1).status).toBe('failed');
  expect(f.reports.some(item => item.status === 'deployed')).toBe(false);
  if (failure === 'script') expect(f.reports.some(item => item.step === 'health')).toBe(false);
  if (failure === 'store') {
    expect(f.reports.at(-1).step).toBe('render');
    expect(f.reports.some(item => item.step === 'runtime')).toBe(false);
    expect(JSON.stringify(f.reports)).not.toContain(f.identity.privateKey);
    await expect(readFile(identityPath(f.cfg))).rejects.toThrow();
  }
  await expect(readFile(join(f.cfg.stateDir, 'installed.json'))).rejects.toThrow();
});

it('does not pass inherited credentials, key contents or captured output to template arguments/events', async () => {
  const f = await fixture();
  const exec = vi.fn(async () => ({ stdout: randomBytes(32).toString('hex') }));
  await runInstall(f.cfg, { ...f, exec });
  expect(JSON.stringify([exec.mock.calls, f.reports])).not.toContain(f.identity.privateKey);
  expect(exec.mock.calls[0][2].env).toEqual({
    ...runtimeEnvironment(f.cfg.stateDir),
    IMAJIN_INSTALL_CONTEXT: expect.any(String), IMAJIN_RENDERED_DIR: expect.any(String),
  });
  expect(exec.mock.calls[0][2]).not.toHaveProperty('stdio', 'inherit');
  const context = JSON.parse(await readFile(exec.mock.calls[0][2].env.IMAJIN_INSTALL_CONTEXT, 'utf8'));
  expect(context.keypair).toEqual(f.keypair);
  expect(context).not.toHaveProperty('keypairPath');
  expect(JSON.stringify(context)).not.toContain(f.identity.privateKey);
});

it.each(['ima-jin/template@main:staff', `ima-jin/template@${sha}:../staff`,
  `ima-jin/template@${sha}:/staff`, `https://evil.test/repo@${sha}:staff`,
  `ima-jin/..@${sha}:staff`, `-evil/repo@${sha}:staff`])('rejects unpinned or unsafe template %s', value => {
  expect(() => parseTemplate(value)).toThrow();
});

it.each([null, {}, { version: 1, steps: [] }, { version: 1, steps: [{}] }, { version: 1, steps: [[]] },
  { version: 1, steps: [{ name: 'runtime', root: true }] },
  { version: 1, steps: [{ name: 'runtime' }, { name: 'runtime' }] },
  { version: 1, steps: [{ name: 'install' }] }, { version: 1, steps: [{ name: 'bad\nstep' }] },
  { version: 1, steps: [{ name: 'fetch' }], extra: true }])('rejects invalid/root/duplicate step declarations %j', manifest => {
  expect(() => validateSteps(manifest)).toThrow();
});

it('refuses root execution, unsafe private files and foreign poll results before fetching', async () => {
  const f = await fixture();
  await expect(runInstall(f.cfg, { ...f, getUid: () => 0 })).rejects.toThrow('non-root');
  f.selected.publicKey = randomBytes(32).toString('hex');
  await expect(runInstall(f.cfg, f)).rejects.toThrow('Foreign');
  expect(f.fetchSource).not.toHaveBeenCalled();
});

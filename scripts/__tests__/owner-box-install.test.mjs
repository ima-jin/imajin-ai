import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, symlink, stat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { runInstall, installIdentity, fetchTemplate, validateSteps } from '../../deploy/owner-box/install.mjs';
import { installMessage, parseTemplate } from '../../deploy/owner-box/install-contract.mjs';
import { claimedIdentity, publicKeyDid, runnerEnvironment } from '../../deploy/owner-box/identity.mjs';
import { memoryStore } from './fixtures/owner-box-store.mjs';
import { fictionalSteps } from './fixtures/fictional-install-steps.mjs';

const origin = 'https://kernel.test';
const sha = 'a'.repeat(40);
const template = `ima-jin/template@${sha}:staff`;
async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), 'box-install-'));
  const cfg = { stateDir, kernelOrigin: origin, instanceId: 'inst_install' };
  const keys = generateKeyPairSync('ed25519');
  const pair = {
    privateKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'),
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
  };
  pair.did = publicKeyDid(pair.publicKey);
  const store = memoryStore();
  const identity = claimedIdentity(cfg, pair, store);
  const signer = identity.signer;
  const checkout = await mkdtemp(join(stateDir, 'fixture-'));
  await writeFile(join(checkout, 'install.json'), JSON.stringify({ version: 1, steps: [{ name: 'runtime' }, { name: 'health' }] }));
  await writeFile(join(checkout, 'install'), '#!/bin/sh\nset -eu\nprintf "%s\\n" "$1" >> "$HOME/executed"\n');
  const selected = { template, requestId: 'initial', instanceId: cfg.instanceId,
    sshPublicKeys: [],
    agentDid: pair.did, publicKey: signer.publicKey,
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
  return { cfg, signer, identity, store, pair, selected, reports, transport, fetchSource, checkout, getUid: () => 1000 };
}
afterEach(() => vi.restoreAllMocks());

it('carries a fictional full declaration into signed history and context without executing its checks or fixes', async () => {
  const f = await fixture();
  await writeFile(join(f.checkout, 'install.json'), JSON.stringify({ version: 1, steps: fictionalSteps }));
  const exec = vi.fn(async () => ({}));
  await runInstall(f.cfg, { ...f, exec });
  const declaration = f.reports.find(item => item.steps);
  expect(declaration).toMatchObject({ step: 'fetch', status: 'ok', steps: fictionalSteps });
  expect(f.reports.filter(item => item.steps)).toHaveLength(1);
  const options = exec.mock.calls[0][2];
  const context = JSON.parse(await readFile(options.env.IMAJIN_INSTALL_CONTEXT, 'utf8'));
  expect(context.steps).toEqual(fictionalSteps);
  expect(context.stepDeclaration).toEqual(declaration);
  expect((await stat(options.env.IMAJIN_INSTALL_CONTEXT)).mode & 0o777).toBe(0o600);
  expect(exec.mock.calls.map(call => [call[0], call[1].at(-1)]))
    .toEqual(fictionalSteps.map(item => ['/bin/sh', item.name]));
  expect(JSON.stringify(exec.mock.calls)).not.toContain('instance.redeploy');
  expect(JSON.stringify(exec.mock.calls)).not.toContain('/profile/edit');
});

it('refuses invalid metadata and an unacknowledged declaration before template execution', async () => {
  const f = await fixture();
  const exec = vi.fn();
  await writeFile(join(f.checkout, 'install.json'), JSON.stringify({
    version: 1, steps: [{ name: 'sample', check: { kind: 'shell', command: 'no' } }],
  }));
  await expect(runInstall(f.cfg, { ...f, exec })).rejects.toThrow('Template install failed');
  expect(exec).not.toHaveBeenCalled();
  expect(f.reports.at(-1)).toMatchObject({ step: 'fetch', status: 'failed' });
  await writeFile(join(f.checkout, 'install.json'), JSON.stringify({ version: 1, steps: fictionalSteps }));
  const transport = async (url, init) => JSON.parse(init.body).steps
    ? new Response(null, { status: 403 }) : f.transport(url, init);
  await expect(runInstall(f.cfg, { ...f, exec, transport })).rejects.toThrow('Template install failed');
  expect(exec).not.toHaveBeenCalled();
  await expect(readFile(join(f.cfg.stateDir, 'installed.json'))).rejects.toThrow();
});

it('executes named template steps, signs every phase, preserves the sole key, and no-ops the same selection', async () => {
  const f = await fixture();
  const keyBefore = f.pair.privateKey;
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  expect(await readFile(join(f.cfg.stateDir, 'executed'), 'utf8')).toBe('runtime\nhealth\n');
  expect(f.reports.map(item => `${item.step}:${item.status}`)).toEqual([
    'fetch:started', 'fetch:ok', 'render:started', 'render:ok',
    'ssh-keys:started', 'ssh-keys:ok',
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
  expect(JSON.parse(await f.store.resolve(f.cfg, f.identity.keypair)).privateKey === keyBefore).toBe(true);
  expect((await installIdentity(f.cfg, f.store)).did).toBe(f.identity.did);
  expect(f.store.write).toHaveBeenCalledTimes(1);
  f.selected.template = template.replace(sha, 'b'.repeat(40));
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  f.selected.requestId = 'att_redeploy';
  await expect(runInstall(f.cfg, f)).resolves.toEqual({ changed: true });
  expect(await readFile(join(f.cfg.stateDir, 'executed'), 'utf8')).toBe('runtime\nhealth\n'.repeat(3));
});

it('does not spend tailnet enrollment when the runner identity cannot be durably sealed, and signs the refusal', async () => {
  const f = await fixture();
  f.selected.tailnet = { configId: `tnet_${'a'.repeat(32)}` };
  f.store.write.mockRejectedValue(new Error('fixture store unavailable'));
  const joinTailnet = vi.fn();
  const transport = async (url, init) => {
    if (url.endsWith('/tailnet/report')) {
      const body = JSON.parse(init.body);
      expect(body.status).toBe('failed');
      expect(body.joined).toBe(false);
      expect(body.signature).toMatch(/^[a-f0-9]{128}$/);
      return Response.json({ accepted: true });
    }
    return f.transport(url, init);
  };
  await expect(runInstall(f.cfg, { ...f, transport, joinTailnet })).rejects.toThrow('Tailnet readiness unavailable');
  expect(joinTailnet).not.toHaveBeenCalled();
  expect(f.fetchSource).not.toHaveBeenCalled();
});

it.each(['store', 'exec'])('passes an opaque %s SecretRef unchanged to the template and rendered map', async source => {
  const f = await fixture();
  const ref = { source, provider: 'configured-provider', id: 'opaque-identity' };
  const identity = { ...f.identity, keypair: ref };
  f.selected.files = [
    { relativePath: 'openclaw/openclaw.json', content: JSON.stringify({
      plugins: { entries: { imajin: { config: {
        keypairPath: '/retired/file', agents: { main: { did: f.identity.did, keypair: {} } },
      } } } },
    }) },
    { relativePath: 'openclaw/SETUP.md', content: 'retired key-file instructions' },
  ];
  const exec = vi.fn(async () => ({}));
  await runInstall(f.cfg, { ...f, identity, exec });
  const env = exec.mock.calls[0][2].env;
  const context = JSON.parse(await readFile(env.IMAJIN_INSTALL_CONTEXT, 'utf8'));
  const rendered = JSON.parse(await readFile(join(env.IMAJIN_RENDERED_DIR, 'openclaw/openclaw.json'), 'utf8'));
  expect(context.keypair).toEqual(ref);
  expect(rendered.plugins.entries.imajin.config.agents.main.keypair).toEqual(ref);
  expect(rendered.plugins.entries.imajin.config).not.toHaveProperty('keypairPath');
  await expect(readFile(join(env.IMAJIN_RENDERED_DIR, 'openclaw/SETUP.md'))).rejects.toThrow();
});

it.each(['write', 'resolve', 'foreign', 'malformed'])('signs a failure before any template/fetch on store %s refusal', async failure => {
  const f = await fixture();
  const exec = vi.fn();
  if (failure === 'write') f.store.write.mockRejectedValue(new Error(f.pair.privateKey));
  if (failure === 'resolve') f.store.resolve.mockRejectedValue(new Error(f.pair.privateKey));
  if (failure === 'foreign') f.store.resolve.mockResolvedValue({ ...f.pair, did: 'did:imajin:foreign' });
  if (failure === 'malformed') f.store.resolve.mockResolvedValue(f.pair.privateKey);
  await expect(runInstall(f.cfg, { ...f, exec })).rejects.toThrow('Template install failed');
  expect(f.reports.map(item => `${item.step}:${item.status}`)).toEqual(['fetch:started', 'fetch:failed']);
  expect(JSON.stringify(f.reports)).not.toContain(f.pair.privateKey);
  expect(f.fetchSource).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
  await expect(readFile(join(f.cfg.stateDir, 'identity.json'))).rejects.toThrow();
  await expect(readFile(join(f.cfg.stateDir, 'installed.json'))).rejects.toThrow();
});

it('resolves the stored signer on restart and refuses tampered identities without a rewrite', async () => {
  const f = await fixture();
  await runInstall(f.cfg, f);
  f.store.write.mockClear();
  await expect(runInstall(f.cfg, { ...f, identity: undefined })).resolves.toEqual({ changed: false });
  expect(f.store.write).not.toHaveBeenCalled();
  f.store.resolve.mockResolvedValue({ ...f.pair, publicKey: '0'.repeat(64) });
  await expect(runInstall(f.cfg, { ...f, identity: undefined })).rejects.toThrow('Sealed runner identity unavailable');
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

it.each(['fetch', 'script', 'signature', 'manifest', 'escape', 'envelope'])('fails closed on %s errors with a signed failure and no installed marker', async failure => {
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
  if (failure === 'signature') {
    const transport = f.transport;
    f.transport = vi.fn(async (url, init) => JSON.parse(init.body).status === 'ok'
      ? new Response(null, { status: 403 }) : transport(url, init));
  }
  await expect(runInstall(f.cfg, f)).rejects.toThrow('Template install failed');
  expect(f.reports.at(-1).status).toBe('failed');
  expect(f.reports.some(item => item.status === 'deployed')).toBe(false);
  if (failure === 'script') expect(f.reports.some(item => item.step === 'health')).toBe(false);
  await expect(readFile(join(f.cfg.stateDir, 'installed.json'))).rejects.toThrow();
});

it('does not pass inherited credentials, key contents or captured output to template arguments/events', async () => {
  const f = await fixture();
  const exec = vi.fn(async () => ({ stdout: randomBytes(32).toString('hex') }));
  await runInstall(f.cfg, { ...f, exec });
  const pair = f.pair;
  expect(JSON.stringify([exec.mock.calls, f.reports])).not.toContain(pair.privateKey);
  expect(exec.mock.calls[0][2].env).toEqual({
    ...runnerEnvironment(f.cfg.stateDir),
    IMAJIN_INSTALL_CONTEXT: expect.any(String), IMAJIN_RENDERED_DIR: expect.any(String),
  });
  expect(exec.mock.calls[0][2]).not.toHaveProperty('stdio', 'inherit');
  const context = JSON.parse(await readFile(exec.mock.calls[0][2].env.IMAJIN_INSTALL_CONTEXT, 'utf8'));
  expect(context.keypair).toEqual(f.identity.keypair);
  expect(context).not.toHaveProperty('keypairPath');
  expect(JSON.stringify(context)).not.toContain(pair.privateKey);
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
  { version: 1, steps: [{ name: 'ssh-keys' }] },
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

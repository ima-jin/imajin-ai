import { afterEach, expect, it, vi } from 'vitest';
import { randomBytes, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createServer } from 'node:net';
import { chmod, mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureTailnet, reportTailnet, sshListening, TAILSCALE_VERSION, withTmpfsKey } from '../../deploy/owner-box/tailnet.mjs';
import { tailnetMessage, tailnetReadinessDeclaration } from '../../deploy/owner-box/tailnet-contract.mjs';
import { validateSteps, installMessage } from '../../deploy/owner-box/install-contract.mjs';
import { runnerEnvironment } from '../../deploy/owner-box/identity.mjs';

const config = { instanceId: 'inst_tailnet', stateDir: '/var/lib/imajin-runner', kernelOrigin: 'https://kernel.test' };
const selected = { configId: `tnet_${'a'.repeat(32)}`, instanceId: config.instanceId,
  ownerDid: 'did:imajin:fixture-owner', tailnet: 'fixture.example', tag: 'tag:fixture-box' };
const running = { BackendState: 'Running', CurrentTailnet: { Name: selected.tailnet },
  Self: { ID: 'fixture-node', Online: true, Tags: [selected.tag], TailscaleIPs: ['100.100.1.2'], DNSName: 'box.fixture.ts.net.' } };
function fixture(initial = { BackendState: 'NeedsLogin' }) {
  const credential = { ...selected, authKey: `tskey-auth-${randomBytes(24).toString('hex')}` };
  let status = initial;
  const exec = vi.fn(async (_command, args) => {
    if (args[0] === 'version') return { stdout: TAILSCALE_VERSION };
    if (args[0] === 'up') { status = running; return { stdout: '' }; }
    return { stdout: JSON.stringify(status) };
  });
  const keyFile = vi.fn(async (_value, action) => action('/run/imajin-runner/fixture/auth'));
  return { credential, exec, keyFile, probeSsh: vi.fn(async () => true) };
}
afterEach(() => vi.restoreAllMocks());

it('uses the shared label/check/fix/who contract with a fixed selector, preserving v1 and v2 signatures', () => {
  const declaration = tailnetReadinessDeclaration();
  expect(declaration).toEqual({ name: 'owner-tailnet-ssh', label: 'Owner can connect over tailnet SSH',
    check: { kind: 'owner-tailnet-ssh', maxAgeSeconds: 150 }, who: 'owner',
    fix: { href: 'https://login.tailscale.com/admin/acls' } });
  expect(validateSteps({ version: 1, steps: [declaration] })).toEqual([declaration]);
  const base = { instanceId: 'inst_fixture', step: 'fetch', status: 'ok' };
  expect(JSON.parse(installMessage(base))[0]).toBe('imajin.owner-box.install.v1');
  const reordered = { who: declaration.who, fix: declaration.fix,
    check: { maxAgeSeconds: 150, kind: 'owner-tailnet-ssh' }, label: declaration.label, name: declaration.name };
  expect(installMessage({ ...base, steps: [reordered] })).toBe(installMessage({ ...base, steps: [declaration] }));
  expect(JSON.parse(installMessage({ ...base, steps: [declaration] }))[0]).toBe('imajin.owner-box.install.v2');
});
it.each([
  { check: { kind: 'owner-tailnet-ssh', maxAgeSeconds: 149 } },
  { check: { kind: 'owner-tailnet-ssh', maxAgeSeconds: 151 } },
  { check: { kind: 'owner-tailnet-ssh' } },
  { check: { kind: 'owner-tailnet-ssh', maxAgeSeconds: 150, step: 'owner-tailnet-ssh' } },
  { who: 'kernel' }, { who: undefined }, { fix: undefined }, { fix: { action: 'instance.redeploy' } },
])('refuses altered tailnet freshness, executable selectors, missing owner or missing page fix', patch => {
  expect(() => validateSteps({ version: 1, steps: [{ ...tailnetReadinessDeclaration(), ...patch }] })).toThrow();
});

it('joins once with a file selector, verifies tailnet/tag, and never carries the credential in argv/env or observations', async () => {
  const f = fixture();
  const result = await ensureTailnet(config, selected, f.credential, f);
  expect(result).toMatchObject({ status: 'ok', joined: true, tagApplied: true, sshdListening: true,
    ips: ['100.100.1.2'], dnsName: 'box.fixture.ts.net.' });
  expect(f.keyFile).toHaveBeenCalledTimes(1);
  const up = f.exec.mock.calls.find(call => call[1][0] === 'up');
  expect(up[1]).toEqual(['up', '--auth-key=file:/run/imajin-runner/fixture/auth',
    `--advertise-tags=${selected.tag}`, '--timeout=30s']);
  expect(up[2].env).toEqual(runnerEnvironment(config.stateDir));
  expect(JSON.stringify([f.exec.mock.calls, result]).includes(f.credential.authKey)).toBe(false);
  await ensureTailnet(config, selected, undefined, f);
  expect(f.exec.mock.calls.filter(call => call[1][0] === 'up')).toHaveLength(1);
  expect(f.keyFile).toHaveBeenCalledTimes(1);
});

it.each([
  { BackendState: 'Stopped' }, { BackendState: 'NeedsMachineAuth' },
  { BackendState: 'NeedsLogin', Self: { ID: 'previously-enrolled' } },
  { ...running, CurrentTailnet: { Name: 'foreign.example' } },
  { ...running, Self: { ...running.Self, Tags: [] } },
  { ...running, Self: { ...running.Self, Online: false } },
  { ...running, Self: { ...running.Self, TailscaleIPs: [] } },
])('never reauthenticates a stopped, unapproved, expired, foreign or untagged box', async status => {
  const f = fixture(status);
  await expect(ensureTailnet(config, selected, f.credential, f)).rejects.toThrow('readiness unavailable');
  expect(f.keyFile).not.toHaveBeenCalled();
  expect(f.exec.mock.calls.some(call => call[1][0] === 'up')).toBe(false);
});

it.each(['configId', 'instanceId', 'ownerDid', 'tailnet', 'tag', 'authKey'])('refuses a claim credential with changed %s', async field => {
  const f = fixture();
  f.credential[field] = 'foreign';
  await expect(ensureTailnet(config, selected, f.credential, f)).rejects.toThrow('readiness unavailable');
  expect(f.keyFile).not.toHaveBeenCalled();
});

it('refuses a mismatched binary, lost credential and captured upstream diagnostics without exposing them', async () => {
  const f = fixture();
  f.exec.mockResolvedValueOnce({ stdout: '0.0.0' });
  await expect(ensureTailnet(config, selected, f.credential, f)).rejects.toThrow('readiness unavailable');
  await expect(ensureTailnet(config, selected, undefined, fixture())).rejects.toThrow('readiness unavailable');
  f.exec.mockRejectedValueOnce(new Error(f.credential.authKey));
  try { await ensureTailnet(config, selected, f.credential, f); }
  catch (error) { expect(String(error).includes(f.credential.authKey)).toBe(false); }
});

it.each([false, true])('uses a 0600 file on actual tmpfs and erases it even when join fails: %s', async fails => {
  const runtime = await mkdtemp('/dev/shm/imajin-tailnet-test-');
  const value = randomBytes(24).toString('hex');
  const action = async path => {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path, 'utf8')) === value).toBe(true);
    if (fails) throw new Error('fixture join failed');
    return 'joined';
  };
  if (fails) await expect(withTmpfsKey(value, action, runtime)).rejects.toThrow('fixture join failed');
  else expect(await withTmpfsKey(value, action, runtime)).toBe('joined');
  expect(await readdir(runtime)).toEqual([]);
  await chmod(runtime, 0o755);
  await expect(withTmpfsKey(value, action, runtime)).rejects.toThrow('readiness unavailable');
});

it('refuses a disk-backed auth-key directory', async () => {
  const disk = await mkdtemp(join(tmpdir(), 'not-tmpfs-'));
  await expect(withTmpfsKey(randomBytes(24).toString('hex'), vi.fn(), disk)).rejects.toThrow('readiness unavailable');
});

it.each([false, true])('signs only closed observations and drops credential references on success/failure: %s', async fails => {
  const keys = generateKeyPairSync('ed25519');
  const f = fixture();
  const identity = { tailnet: f.credential, signer: { sign: value => sign(null, Buffer.from(value), keys.privateKey).toString('hex') } };
  const transport = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    expect(verify(null, Buffer.from(tailnetMessage(body)), keys.publicKey, Buffer.from(body.signature, 'hex'))).toBe(true);
    expect(body.status).toBe(fails ? 'failed' : 'ok');
    expect(init.redirect).toBe('error');
    expect(JSON.stringify(body).includes(f.credential.authKey)).toBe(false);
    return Response.json({ accepted: true });
  });
  const joinTailnet = fails ? vi.fn(async () => { throw new Error(f.credential.authKey); })
    : (...args) => ensureTailnet(...args, f);
  if (fails) await expect(reportTailnet(config, selected, identity, transport, joinTailnet)).rejects.toThrow('readiness unavailable');
  else await reportTailnet(config, selected, identity, transport, joinTailnet);
  expect(identity).not.toHaveProperty('tailnet');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('does not treat a successful local report as acknowledged when the kernel refuses it', async () => {
  await expect(reportTailnet(config, selected, { signer: { sign: () => 'fixture' } },
    async () => new Response(null, { status: 403 }), async () => ({ status: 'ok' }))).rejects.toThrow('readiness unavailable');
});

it.each(['SSH-2.0-OpenSSH_fixture\r\n', 'not-ssh\n', ''])('observes only a real local SSH banner, not mere TCP listen', async banner => {
  const server = createServer(socket => socket.end(banner));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { expect(await sshListening('127.0.0.1', server.address().port)).toBe(banner.startsWith('SSH-2.0-')); }
  finally { await new Promise(resolve => server.close(resolve)); }
});

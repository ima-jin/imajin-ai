import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readlink, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { promote, validateConfig, validateRelease, verifyArtifact, httpsRead, RELEASE_PATH, SERVICE } from '../../deploy/agent-passthrough/update.mjs';
import { install, UPDATE_UNIT, TIMER_UNIT } from '../../deploy/agent-passthrough/install.mjs';

const config = { nodeUrl: 'https://kernel.example', did: 'did:imajin:agent', actAs: 'did:imajin:org', keypairPath: join(tmpdir(), 'agent.json') };
const sha = 'a'.repeat(40);
const artifact = gzipSync('export const prebuilt = true;\n');
const release = { sha, sha256: createHash('sha256').update(artifact).digest('hex'),
  bytes: artifact.length, format: 'mjs.gz', artifactPath: `${RELEASE_PATH}/${sha}/artifact` };
let root;
let deps;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'imajin-updater-'));
  deps = { state: join(root, 'state'), units: join(root, 'units'),
    ctl: vi.fn(() => 'active'), check: vi.fn(), candidate: vi.fn() };
  await mkdir(deps.units);
  if (process.platform === 'win32') {
    // NTFS cannot atomically replace a directory junction. Model POSIX rename
    // here; Linux CI uses the real pointCurrent implementation.
    deps.point = async target => {
      await rm(join(deps.state, 'current'), { force: true });
      await symlink(target, join(deps.state, 'current'), 'junction');
    };
  }
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });

describe('agent bundle install and updater', () => {
  it('dry-runs without filesystem, user or systemd mutations', async () => {
    const ctl = vi.fn();
    const execute = vi.fn();
    const output = await install(config, { dryRun: true, ctl, execute });
    expect(output.join('\n')).toContain('candidate 127.0.0.1:8788');
    expect(output.join('\n')).toContain('waiting on ima-jin/openclaw-imajin-plugin#152');
    expect(ctl).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(UPDATE_UNIT).toContain('/usr/bin/flock -n');
    expect(UPDATE_UNIT).not.toMatch(/GitHub|GITHUB_TOKEN|EnvironmentFile/);
    expect(TIMER_UNIT).toContain('OnUnitActiveSec=15min');
  });

  it.each([
    { nodeUrl: 'http://kernel.example' }, { nodeUrl: 'https://user:password@kernel.example' },
    { nodeUrl: 'https://kernel.example/path' }, { nodeUrl: 'https://kernel.example/?query' },
    { did: 'not-a-did' }, { actAs: '' }, { keypairPath: 'relative' }, { keypairPath: '/path/to/placeholder' },
  ])('refuses invalid configuration %j', patch => {
    expect(() => validateConfig({ ...config, ...patch })).toThrow();
  });

  it.each([
    { sha: '../escape' }, { sha256: 'bad' }, { bytes: 0 }, { bytes: 33 * 1024 * 1024 },
    { bytes: 1.5 }, { artifactPath: 'https://elsewhere.example/artifact' }, { format: 'tar' },
  ])('refuses invalid release metadata %j', patch => {
    expect(() => validateRelease({ ...release, ...patch })).toThrow();
  });

  it('verifies digest before decompression, filesystem or systemd access', async () => {
    await expect(promote(config, release, Buffer.from('not gzip'), deps)).rejects.toThrow('digest');
    expect(deps.ctl).not.toHaveBeenCalled();
    expect(deps.candidate).not.toHaveBeenCalled();
    expect(verifyArtifact(release, artifact).toString()).toContain('prebuilt');
    const invalid = Buffer.from('not gzip');
    expect(() => verifyArtifact({ ...release, bytes: invalid.length,
      sha256: createHash('sha256').update(invalid).digest('hex') }, invalid)).toThrow();
  });

  it('promotes a prebuilt candidate and pins agent-mode loopback service', async () => {
    await expect(promote(config, release, artifact, deps)).resolves.toBe('promoted');
    expect(deps.check.mock.calls).toEqual([[8788], [8787]]);
    const unit = await readFile(join(deps.units, SERVICE), 'utf8');
    expect(unit).toContain('INFER_PROXY_AUTH_MODE=agent');
    expect(unit).toContain('INFER_PROXY_HOST=127.0.0.1');
    expect(unit).not.toMatch(/EnvironmentFile|PRIVATE_KEY|TOKEN|pnpm|turbo/);
    expect(await readFile(join(deps.state, 'current', 'server.mjs'), 'utf8')).toContain('prebuilt');
  });

  it('same SHA checks live health without a restart or candidate', async () => {
    await promote(config, release, artifact, deps);
    deps.ctl.mockClear(); deps.check.mockClear(); deps.candidate.mockClear();
    await expect(promote(config, release, artifact, deps)).resolves.toBe('same-SHA no-op');
    expect(deps.check.mock.calls).toEqual([[8787]]);
    expect(deps.ctl).not.toHaveBeenCalled();
    expect(deps.candidate).not.toHaveBeenCalled();
  });

  it('candidate failure leaves the hand-installed service untouched', async () => {
    await writeFile(join(deps.units, SERVICE), 'old WorkingDirectory=/home/agent/v0.8.38\n');
    deps.check.mockRejectedValueOnce(new Error('candidate failed'));
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toContain('v0.8.38');
    expect(deps.ctl).not.toHaveBeenCalledWith('restart', SERVICE);
    expect(deps.ctl).toHaveBeenCalledWith('stop', 'infer-passthrough-candidate.service');
  });

  it('takes over a hand install and retains its unit and drop-ins as rollback evidence', async () => {
    await writeFile(join(deps.units, SERVICE), 'old WorkingDirectory=/home/agent/v0.8.38\n');
    await mkdir(join(deps.units, `${SERVICE}.d`));
    await writeFile(join(deps.units, `${SERVICE}.d`, 'override.conf'), '[Service]\nEnvironment=INFER_PROXY_AUTH_MODE=agent\n');
    await expect(promote(config, release, artifact, deps)).resolves.toBe('promoted');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toContain('current/server.mjs');
  });

  it('failed takeover restores original unit, drop-ins and old working directory', async () => {
    const old = '[Service]\nWorkingDirectory=/home/agent/v0.8.38\n';
    const override = '[Service]\nEnvironment=INFER_PROXY_AUTH_MODE=agent\n';
    await writeFile(join(deps.units, SERVICE), old);
    await mkdir(join(deps.units, `${SERVICE}.d`));
    await writeFile(join(deps.units, `${SERVICE}.d`, 'override.conf'), override);
    deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error('live failed')).mockResolvedValueOnce();
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe(old);
    expect(await readFile(join(deps.units, `${SERVICE}.d`, 'override.conf'), 'utf8')).toBe(override);
    expect(deps.check.mock.calls).toEqual([[8788], [8787], [8787]]);
  });

  it('failed promotion restores an existing current release link', async () => {
    const old = join(root, 'previous');
    await mkdir(old);
    await mkdir(deps.state);
    await symlink(old, join(deps.state, 'current'), 'junction');
    await writeFile(join(deps.units, SERVICE), 'old unit');
    deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error('live failed')).mockResolvedValueOnce();
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(await readlink(join(deps.state, 'current'))).toBe(old);
  });

  it('fresh-install rollback leaves no service or current link', async () => {
    deps.ctl.mockImplementation((command) => { if (command === 'is-active') throw new Error('inactive'); });
    // The candidate is-active check succeeds, only initial live lookup is inactive.
    deps.ctl.mockImplementationOnce(() => { throw new Error('inactive'); }).mockReturnValue('');
    deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error('failed'));
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    await expect(readFile(join(deps.units, SERVICE))).rejects.toThrow();
    expect(deps.ctl).toHaveBeenCalledWith('stop', SERVICE);
  });

  it('HTTPS transport refuses HTTP, redirects, unsuccessful responses and oversize bodies', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetch);
    await expect(httpsRead('http://kernel.example')).rejects.toThrow('HTTPS');
    expect(fetch).not.toHaveBeenCalled();
    expect((await httpsRead('https://kernel.example')).toString()).toBe('ok');
    expect(fetch.mock.calls[0][1].redirect).toBe('error');
    fetch.mockResolvedValueOnce(new Response('', { status: 302 }));
    await expect(httpsRead('https://kernel.example')).rejects.toThrow('refused');
    fetch.mockResolvedValueOnce(new Response('large'));
    await expect(httpsRead('https://kernel.example', {}, 2)).rejects.toThrow('too large');
  });
});

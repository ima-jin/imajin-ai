import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readlink, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { promote, update, agentToken, health, validateConfig, validateRelease, verifyArtifact, httpsRead, trustedPath, RELEASE_PATH, SERVICE } from '../../deploy/agent-passthrough/update.mjs';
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
    ctl: vi.fn(() => 'active'), check: vi.fn(), candidate: vi.fn(), trust: vi.fn() };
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
  it('retains the separate GitHub box unit and routing through promotion, no-op and rollback', async () => {
    const boxUnit = join(deps.units, 'imajin-github-box.service');
    const boxRouting = join(root, 'github-box-routing');
    await writeFile(boxUnit, 'ExecStart=/usr/bin/node /usr/local/libexec/imajin-github-box/github-tls.mjs');
    await writeFile(boxRouting, 'api_host: 127.0.0.2');
    expect(await promote(config, release, artifact, deps)).toBe('promoted');
    expect(await promote(config, release, artifact, deps)).toBe('same-SHA no-op');
    const nextSha = 'b'.repeat(40);
    deps.check.mockResolvedValueOnce().mockResolvedValueOnce().mockRejectedValueOnce(new Error('live unavailable')).mockResolvedValueOnce();
    await expect(promote(config, { ...release, sha: nextSha, artifactPath: `${RELEASE_PATH}/${nextSha}/artifact` }, artifact, deps))
      .rejects.toThrow('previous service restored');
    expect(await readFile(boxUnit, 'utf8')).toContain('imajin-github-box/github-tls.mjs');
    expect(await readFile(boxRouting, 'utf8')).toBe('api_host: 127.0.0.2');
    expect(deps.ctl.mock.calls.flat()).not.toContain('imajin-github-box.service');
  });
  function keyFiles(patch = {}) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return { publicKey, files: {
      inspect: async () => ({ isFile: () => true, isSymbolicLink: () => false, mode: 0o600 }),
      readKey: async () => JSON.stringify({ privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex'), did: config.did, ...patch }),
    } };
  }

  it.each(['did:imajin:person', 'did:imajin:org'])('signs the self-issued agent mint contract for owner %s', async actAs => {
    const { publicKey, files } = keyFiles();
    const read = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body.appDid).toBe(config.did);
      expect(body.principalDid).toBe(config.did);
      expect(verify(null, Buffer.from(`${config.did}:${config.did}:${body.nonce}:${body.timestamp}`),
        publicKey, Buffer.from(body.signature, 'hex'))).toBe(true);
      expect(verify(null, Buffer.from(`${config.did}:${actAs}:${body.nonce}:${body.timestamp}`),
        publicKey, Buffer.from(body.signature, 'hex'))).toBe(false);
      expect(body).not.toHaveProperty('privateKey');
      return Buffer.from(JSON.stringify({ token: 'ephemeral-fake-response' }));
    });
    expect(await agentToken({ ...config, actAs }, read, files)).toBe('ephemeral-fake-response');
    expect(read.mock.calls[0][0]).toBe(`${config.nodeUrl}/auth/api/apps/token`);
  });

  it('stages runtime-readable code even with the timer umask 0077', async () => {
    const previous = process.umask(0o077);
    try {
      await expect(promote(config, release, artifact, deps)).resolves.toBe('promoted');
      expect(await readFile(join(deps.state, 'current', 'server.mjs'), 'utf8')).toContain('prebuilt');
      if (process.platform !== 'win32') {
        for (const path of [deps.state, join(deps.state, 'releases'), join(deps.state, 'releases', sha)]) {
          expect((await stat(path)).mode & 0o777).toBe(0o755);
        }
        expect((await stat(join(deps.state, 'current', 'server.mjs'))).mode & 0o777).toBe(0o644);
      }
    } finally { process.umask(previous); }
  });

  it('a stop request during candidate validation never switches the live service', async () => {
    let interrupted = false;
    deps.checkContinue = () => { if (interrupted) throw new Error('interrupted'); };
    deps.candidate.mockImplementation(() => { interrupted = true; });
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(deps.ctl).not.toHaveBeenCalledWith('restart', SERVICE);
    expect(deps.ctl).toHaveBeenCalledWith('stop', 'infer-passthrough-candidate.service');
  });

  it('a stop request after restart restores the prior service and verifies rollback', async () => {
    await writeFile(join(deps.units, SERVICE), 'prior agent unit');
    let interrupted = false;
    deps.checkContinue = () => { if (interrupted) throw new Error('interrupted'); };
    deps.ctl.mockImplementation(command => {
      if (command === 'restart') interrupted = true;
      return 'active';
    });
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe('prior agent unit');
    expect(deps.check.mock.calls).toEqual([[8787], [8788], [8787], [8787]]);
  });

  it('reports an unhealthy rollback instead of claiming recovery', async () => {
    await writeFile(join(deps.units, SERVICE), 'prior agent unit');
    deps.check.mockResolvedValueOnce().mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('live failed')).mockRejectedValueOnce(new Error('rollback failed'));
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('rollback is unhealthy');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe('prior agent unit');
  });

  it('refuses takeover if the existing live service is not healthy in agent mode', async () => {
    await writeFile(join(deps.units, SERVICE), 'old host-static unit');
    deps.check.mockRejectedValueOnce(new Error('not agent-mode'));
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('not agent-mode');
    expect(deps.candidate).not.toHaveBeenCalled();
    expect(deps.ctl).not.toHaveBeenCalledWith('restart', SERVICE);
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe('old host-static unit');
  });

  it.each([
    { did: 'did:imajin:someone-else' }, { privateKey: '' }, { privateKey: undefined },
  ])('refuses mismatched or invalid keypair %j', async patch => {
    const { files } = keyFiles(patch);
    await expect(agentToken(config, vi.fn(), files)).rejects.toThrow();
  });

  it.each([
    { isFile: () => false, isSymbolicLink: () => false, mode: 0o600 },
    { isFile: () => true, isSymbolicLink: () => true, mode: 0o600 },
    { isFile: () => true, isSymbolicLink: () => false, mode: 0o644 },
  ])('refuses an unsafe keypair file', async info => {
    const { files } = keyFiles();
    await expect(agentToken(config, vi.fn(), { ...files, inspect: async () => info })).rejects.toThrow('private regular');
  });

  it('rejects an invalid mint response without touching systemd', async () => {
    const { files } = keyFiles();
    await expect(agentToken(config, async () => Buffer.from('{}'), files)).rejects.toThrow('unavailable');
  });

  it('pulls metadata and bytes with only the agent bearer and promotes them', async () => {
    const { files } = keyFiles();
    const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify({ token: 'ephemeral-fake-response' })))
      .mockResolvedValueOnce(Buffer.from(JSON.stringify(release))).mockResolvedValueOnce(artifact);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, authMode: 'agent', credentialRequired: true })));
    await expect(update(config, { ...deps, read, keyFiles: files, check: health })).resolves.toBe('promoted');
    expect(JSON.parse(read.mock.calls[0][1].body).principalDid).toBe(config.did);
    expect(read.mock.calls[1][0]).toBe(config.nodeUrl + RELEASE_PATH);
    expect(read.mock.calls[2][0]).toBe(config.nodeUrl + release.artifactPath);
    expect(read.mock.calls[1][1].headers).toEqual({ Authorization: 'Bearer ephemeral-fake-response' });
    expect(read.mock.calls[2][1].headers).toEqual(read.mock.calls[1][1].headers);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:8788/health', 'http://127.0.0.1:8787/health',
    ]);
  });

  it('rejects an initial bundle SHA that is no longer current production', async () => {
    const { files } = keyFiles();
    const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify({ token: 'ephemeral-fake-response' })))
      .mockResolvedValueOnce(Buffer.from(JSON.stringify(release)));
    await expect(update({ ...config, initialSha: 'b'.repeat(40) }, { ...deps, read, keyFiles: files })).rejects.toThrow('pin changed');
    expect(deps.candidate).not.toHaveBeenCalled();
  });

  it('cannot replace a candidate directory and leaves the live service untouched', async () => {
    await mkdir(join(deps.state, 'candidate'), { recursive: true });
    await writeFile(join(deps.state, 'candidate', 'retained'), 'not a link');
    await writeFile(join(deps.units, SERVICE), 'prior agent unit');
    await expect(promote(config, release, artifact, deps)).rejects.toMatchObject({ reason: 'candidate_unhealthy' });
    expect(deps.candidate).not.toHaveBeenCalled();
    expect(deps.ctl).not.toHaveBeenCalledWith('restart', SERVICE);
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe('prior agent unit');
    expect(await readFile(join(deps.state, 'candidate', 'retained'), 'utf8')).toBe('not a link');
  });

  it('agent-mode health uses fixed loopback with redirects refused', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, authMode: 'agent', credentialRequired: true }));
    vi.stubGlobal('fetch', fetch);
    await health(8788);
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8788/health');
    expect(fetch.mock.calls[0][1].redirect).toBe('error');
  });
  it.each([
    { ok: true, authMode: 'host-static', credentialRequired: true },
    { ok: false, authMode: 'agent', credentialRequired: true },
    { ok: true, authMode: 'agent', credentialRequired: false },
  ])('refuses non-agent or non-ready health %j', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    await expect(health(8788, 1)).rejects.toThrow('Agent-mode health');
  });
  it.each([
    { uid: 1000, mode: 0o755, isSymbolicLink: () => false },
    { uid: 0, mode: 0o777, isSymbolicLink: () => false },
    { uid: 0, mode: 0o755, isSymbolicLink: () => true },
  ])('rejects untrusted privileged path metadata', async info => {
    await expect(trustedPath(root, async () => info)).rejects.toThrow('root-owned');
  });
  it('installs a timer in a temporary prefix and starts it only after initial update succeeds', async () => {
    const ctl = vi.fn();
    const execute = vi.fn();
    const result = await install(config, { root, ctl, execute, trust: vi.fn(), setOwner: vi.fn(), loadRelease: async () => release });
    expect(result.installed).toBe(true);
    expect(ctl.mock.calls).toEqual([
      ['daemon-reload'], ['start', 'imajin-agent-passthrough-update.service'],
      ['enable', SERVICE], ['enable', '--now', 'imajin-agent-passthrough-update.timer'],
    ]);
    const installed = JSON.parse(await readFile(`${root}/etc/imajin/agent-passthrough.json`, 'utf8'));
    expect(installed).toEqual({ ...config, initialSha: sha });
    expect(await readFile(`${root}/usr/local/libexec/imajin-agent-passthrough/update.mjs`, 'utf8')).toContain('verifyArtifact');
  });
  it('does not enable the timer when the initial update fails', async () => {
    const ctl = vi.fn(command => { if (command === 'start') throw new Error('initial update refused'); });
    await expect(install(config, { root, ctl, execute: vi.fn(), trust: vi.fn(), setOwner: vi.fn(), loadRelease: async () => release })).rejects.toMatchObject({ reason: 'initial_update_failed' });
    expect(ctl).not.toHaveBeenCalledWith('enable', '--now', 'imajin-agent-passthrough-update.timer');
  });
  it('dry-runs without filesystem, user or systemd mutations', async () => {
    const ctl = vi.fn();
    const execute = vi.fn();
    const { steps: output, installed } = await install(config, { dryRun: true, ctl, execute, trust: vi.fn() });
    expect(installed).toBe(false);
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
    await expect(promote(config, { ...release, sha256: '0'.repeat(64) }, artifact, deps)).rejects.toThrow('digest');
    expect(deps.ctl).not.toHaveBeenCalled();
    expect(deps.candidate).not.toHaveBeenCalled();
    expect(verifyArtifact(release, artifact).toString()).toContain('prebuilt');
    const invalid = Buffer.from('not gzip');
    expect(() => verifyArtifact({ ...release, bytes: invalid.length,
      sha256: createHash('sha256').update(invalid).digest('hex') }, invalid)).toThrow();
  });

  it('promotes a prebuilt candidate and pins agent-mode loopback service', async () => {
    const candidatePath = join(deps.state, 'candidate');
    const target = join(deps.state, 'releases', sha);
    await mkdir(deps.state);
    // A previous attempt's link must be replaced, not followed or reused.
    await symlink(join(root, 'stale-release'), candidatePath, 'junction');
    deps.candidate.mockImplementation(async directory => {
      expect(directory).toBe(candidatePath);
      expect(await readlink(directory)).toBe(target);
      expect(await readFile(join(directory, 'server.mjs'), 'utf8')).toContain('prebuilt');
    });
    await expect(promote(config, release, artifact, deps)).resolves.toBe('promoted');
    expect(deps.candidate).toHaveBeenCalledWith(candidatePath);
    expect(await readlink(join(deps.state, 'current'))).toBe(target);
    expect(deps.check.mock.calls).toEqual([[8788], [8787]]);
    const unit = await readFile(join(deps.units, SERVICE), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${join(deps.state, 'current')}`);
    expect(unit).toContain(`ExecStart=/usr/bin/node ${join(deps.state, 'current', 'server.mjs')}`);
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
    deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error('candidate failed'));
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
    deps.check.mockResolvedValueOnce().mockResolvedValueOnce().mockRejectedValueOnce(new Error('live failed')).mockResolvedValueOnce();
    await expect(promote(config, release, artifact, deps)).rejects.toThrow('restored');
    expect(await readFile(join(deps.units, SERVICE), 'utf8')).toBe(old);
    expect(await readFile(join(deps.units, `${SERVICE}.d`, 'override.conf'), 'utf8')).toBe(override);
    expect(deps.check.mock.calls).toEqual([[8787], [8788], [8787], [8787]]);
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

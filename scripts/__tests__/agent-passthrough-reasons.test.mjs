import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  PassthroughFailure, reasonCode, reportFailure, updaterFailure, trustedPath, validateConfig,
  validateRelease, verifyArtifact, httpsRead, agentToken, update, promote, health, readConfig, RELEASE_PATH,
} from '../../deploy/agent-passthrough/update.mjs';
import { install, initialUpdateFailure, SOURCE_ERROR, UPDATE_SERVICE } from '../../deploy/agent-passthrough/install.mjs';

const config = { nodeUrl: 'https://kernel.example', did: 'did:imajin:agent', actAs: 'did:imajin:org', keypairPath: '/agent.json' };
const artifact = gzipSync('export const ready = true;');
const sha = 'a'.repeat(40);
const release = { sha, sha256: createHash('sha256').update(artifact).digest('hex'),
  bytes: artifact.length, format: 'mjs.gz', artifactPath: `${RELEASE_PATH}/${sha}/artifact` };
const invocation = 'a'.repeat(32);
let root;
let deps;
let keyFiles;
let sensitive;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'updater-reasons-'));
  deps = { state: join(root, 'state'), units: join(root, 'units'),
    ctl: vi.fn(() => 'active'), check: vi.fn(), candidate: vi.fn(), trust: vi.fn() };
  await mkdir(deps.units);
  if (process.platform === 'win32') {
    deps.point = async target => {
      await rm(join(deps.state, 'current'), { force: true });
      await symlink(target, join(deps.state, 'current'), 'junction');
    };
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  keyFiles = {
    inspect: async () => ({ isFile: () => true, isSymbolicLink: () => false, mode: 0o600 }),
    readKey: async () => JSON.stringify({ did: config.did, privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex') }),
  };
  // Runtime-generated canary, not a stored credential.
  sensitive = randomBytes(32).toString('hex');
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });

async function expectReason(operation, reason) {
  const error = await operation.catch(error => error);
  expect(error).toBeInstanceOf(PassthroughFailure);
  expect(error).toMatchObject({ reason });
  const log = vi.fn();
  reportFailure('agent-passthrough update failed', error, 'update_failed', log);
  expect(log.mock.calls).toEqual([[`agent-passthrough update failed: ${reason}`]]);
}

describe('fixed updater diagnostics', () => {
  it.each([
    ['path_not_root_owned', { uid: 1000 }],
    ['path_writable', { mode: 0o777 }],
    ['path_symlink', { isSymbolicLink: () => true }],
  ])('classifies %s without a path', async (reason, patch) => {
    await expectReason(trustedPath(root, async () => ({
      uid: 0, mode: 0o755, isSymbolicLink: () => false, ...patch,
    })), reason);
  });

  it('classifies inaccessible paths and never prints filesystem error text', async () => {
    await expectReason(trustedPath(root, async () => { throw new Error(sensitive); }), 'path_unavailable');
  });

  it.each([undefined, {}, { ...config, nodeUrl: 'invalid' }, { ...config, actAs: '' }])('classifies invalid configuration', value => {
    expect(() => validateConfig(value)).toThrow(expect.objectContaining({ reason: 'config_invalid' }));
  });

  it('classifies malformed or unreadable config without printing its contents', async () => {
    await expectReason(readConfig('/config', async () => sensitive), 'config_invalid');
    await expectReason(readConfig('/config', async () => { throw new Error(sensitive); }), 'config_invalid');
  });

  it.each([
    ['/auth/api/apps/token', 403, { code: 'no_live_grant' }, 'token_refused:403/no_live_grant'],
    ['/auth/api/apps/token', 403, { code: 'app_not_registered' }, 'token_refused:403/app_not_registered'],
    ['/auth/api/apps/token', 503, { code: 'database_timeout' }, 'token_refused:503/database_timeout'],
    ['/auth/api/apps/token', 401, {}, 'token_refused:401'],
    [RELEASE_PATH, 403, {}, 'release_refused:403'],
    [`${RELEASE_PATH}/${sha}/artifact`, 404, {}, 'artifact_refused:404'],
  ])('classifies HTTP refusal %s %s', async (path, status, body, reason) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...body, token: sensitive, error: sensitive }, { status })));
    await expectReason(httpsRead(config.nodeUrl + path), reason);
  });

  it.each(['unknown', 'malformed', 'oversize', 'null'])('does not echo %s token error bodies', async kind => {
    const body = { unknown: JSON.stringify({ code: sensitive, error: sensitive }),
      malformed: sensitive, oversize: sensitive.repeat(2048), null: 'null' }[kind];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 403 })));
    await expectReason(httpsRead(`${config.nodeUrl}/auth/api/apps/token`), 'token_refused:403');
  });

  it('classifies HTTPS, transport and response limits', async () => {
    await expectReason(httpsRead('http://kernel.example'), 'https_required');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(sensitive)));
    await expectReason(httpsRead(config.nodeUrl), 'request_failed');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('oversize')));
    await expectReason(httpsRead(config.nodeUrl, {}, 2), 'response_too_large');
  });

  it.each([
    ['keypair_did_mismatch', { did: 'did:imajin:other' }],
    ['keypair_missing', {}],
    ['keypair_invalid', { privateKey: 'invalid' }],
  ])('classifies %s', async (reason, keypair) => {
    await expectReason(agentToken(config, vi.fn(), { ...keyFiles, readKey: async () => JSON.stringify(keypair) }), reason);
  });

  it('classifies unreadable, unsafe and malformed key files', async () => {
    await expectReason(agentToken(config, vi.fn(), { ...keyFiles, inspect: async () => { throw new Error(sensitive); } }), 'keypair_missing');
    await expectReason(agentToken(config, vi.fn(), { ...keyFiles, inspect: async () => ({
      isFile: () => true, isSymbolicLink: () => false, mode: 0o644,
    }) }), 'keypair_unsafe');
    for (const body of [sensitive, 'null']) {
      await expectReason(agentToken(config, vi.fn(), { ...keyFiles, readKey: async () => body }), 'keypair_invalid');
    }
  });

  it.each(['{}', 'null', 'invalid'])('classifies unusable token response %s', async body => {
    await expectReason(agentToken(config, async () => Buffer.from(body), keyFiles), 'token_unavailable');
  });

  it('classifies release validation, digest and decompression failures', () => {
    expect(() => validateRelease({ ...release, bytes: 0 })).toThrow(expect.objectContaining({ reason: 'release_invalid' }));
    expect(() => verifyArtifact(release, Buffer.from(sensitive))).toThrow(expect.objectContaining({ reason: 'digest_mismatch' }));
    const invalid = Buffer.from('not gzip');
    expect(() => verifyArtifact({ ...release, bytes: invalid.length,
      sha256: createHash('sha256').update(invalid).digest('hex') }, invalid)).toThrow(expect.objectContaining({ reason: 'artifact_invalid' }));
  });

  it.each([['release_failed', 1], ['artifact_failed', 2]])('classifies %s', async (reason, failedRead) => {
    let calls = 0;
    const read = async () => {
      if (calls++ === failedRead) throw new Error(sensitive);
      return calls === 1 ? Buffer.from(JSON.stringify({ token: sensitive })) : Buffer.from(JSON.stringify(release));
    };
    await expectReason(update(config, { ...deps, read, keyFiles }), reason);
  });

  it.each([
    [403, 'no_live_grant'], [403, 'app_not_registered'], [503, 'database_timeout'],
    [401, undefined], [404, undefined],
  ])('preserves self-principal mint refusal %s/%s through the entire update', async (status, code) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ code, token: sensitive, error: sensitive }, { status }));
    vi.stubGlobal('fetch', fetch);
    await expectReason(update(config, { ...deps, keyFiles }), `token_refused:${status}${code ? `/${code}` : ''}`);
    expect(JSON.parse(fetch.mock.calls[0][1].body).principalDid).toBe(config.did);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(deps.ctl).not.toHaveBeenCalled();
  });

  it('classifies unexpected local mint failures without raw details', async () => {
    await expectReason(update(config, { ...deps, keyFiles: { ...keyFiles, inspect: async () => null } }), 'token_failed');
  });

  it('classifies changed initial production pin', async () => {
    const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify({ token: sensitive })))
      .mockResolvedValueOnce(Buffer.from(JSON.stringify(release)));
    await expectReason(update({ ...config, initialSha: 'b'.repeat(40) }, { ...deps, keyFiles, read }), 'initial_pin_changed');
  });

  it.each([[8788, 'candidate_unhealthy'], [8787, 'live_unhealthy']])('classifies health failure on %s', async (port, reason) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(sensitive)));
    await expectReason(health(port, 1), reason);
  });

  it.each(['candidate_unhealthy', 'live_unhealthy', 'promotion_failed', 'rollback_unhealthy', 'update_interrupted'])('retains %s across promotion and rollback', async reason => {
    if (reason === 'candidate_unhealthy') {
      deps.candidate.mockRejectedValue(new Error(sensitive));
      deps.ctl.mockImplementation(command => { if (command === 'stop') throw new Error(sensitive); return ''; });
    }
    if (reason === 'live_unhealthy') deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error(sensitive));
    if (reason === 'promotion_failed') deps.ctl.mockImplementation(command => { if (command === 'restart') throw new Error(sensitive); return ''; });
    if (reason === 'rollback_unhealthy') {
      deps.check.mockResolvedValueOnce().mockRejectedValueOnce(new Error(sensitive));
      deps.ctl.mockImplementation((command, service) => {
        if (command === 'stop' && service === 'infer-passthrough.service') throw new Error(sensitive);
        return '';
      });
    }
    if (reason === 'update_interrupted') deps.checkContinue = () => { throw new PassthroughFailure('update_interrupted'); };
    await expectReason(promote(config, release, artifact, deps), reason);
  });
});

describe('installer reason propagation and output boundary', () => {
  it.each([
    ['source_not_root_owned', { uid: 1000 }],
    ['source_writable', { mode: 0o777 }],
    ['source_symlink', { isSymbolicLink: () => true }],
    ['source_unavailable', null],
    ['source_refused', undefined],
  ])('reports %s without raw source or filesystem details', async (reason, metadata) => {
    const loadRelease = vi.fn();
    const ctl = vi.fn();
    const setOwner = vi.fn();
    const trust = metadata === undefined ? async () => { throw new Error(sensitive); } :
      path => trustedPath(path, async () => {
        if (metadata === null) throw new Error(sensitive);
        return { uid: 0, mode: 0o755, isSymbolicLink: () => false, ...metadata };
      });
    const operation = install(config, { root, trust, ctl, setOwner, loadRelease });
    await expectReason(operation, reason);
    await expect(operation).rejects.toThrow(SOURCE_ERROR);
    expect(loadRelease).not.toHaveBeenCalled();
    expect(ctl).not.toHaveBeenCalled();
    expect(setOwner).not.toHaveBeenCalled();
  });

  it('reports ownership normalization failures without exposing filesystem details', async () => {
    const ctl = vi.fn();
    await expectReason(install(config, { root, ctl, trust: vi.fn(), loadRelease: async () => release,
      setOwner: async () => { throw new Error(sensitive); },
    }), 'ownership_normalization_failed');
    expect(ctl).not.toHaveBeenCalled();
  });

  it('classifies missing plugin configuration after source trust succeeds', async () => {
    await expectReason(install(undefined, { dryRun: true, trust: vi.fn() }), 'config_invalid');
  });

  it.each(['path_not_root_owned', 'token_refused:403/no_live_grant', 'token_refused:403/app_not_registered',
    'token_refused:503/database_timeout', 'token_refused:401', 'token_refused:404',
    'release_refused:403', 'digest_mismatch', 'candidate_unhealthy'])('surfaces updater %s without enabling timer', async reason => {
    const ctl = vi.fn(command => {
      if (command === 'start') throw new Error(sensitive);
      return invocation;
    });
    const execute = vi.fn(() => Buffer.from(`${sensitive}\nagent-passthrough update failed: ${reason}\n`));
    const operation = install(config, { root, ctl, execute, trust: vi.fn(), setOwner: vi.fn(), loadRelease: async () => release });
    await expect(operation).rejects.toMatchObject({ reason });
    const error = await operation.catch(error => error);
    const log = vi.fn();
    reportFailure('Agent passthrough install failed', error, 'install_failed', log);
    expect(log.mock.calls).toEqual([[`Agent passthrough install failed: ${reason}`]]);
    expect(execute).toHaveBeenCalledWith('/usr/bin/journalctl', '--boot', '--no-pager', '--output=cat',
      '--lines=50', `--unit=${UPDATE_SERVICE}`, `_SYSTEMD_INVOCATION_ID=${invocation}`);
    expect(ctl).not.toHaveBeenCalledWith('enable', '--now', 'imajin-agent-passthrough-update.timer');
  });

  it.each(['', 'invalid', 'a'.repeat(31), 'a'.repeat(33)])('does not read stale journal without valid invocation %s', id => {
    const execute = vi.fn();
    expect(reasonCode(initialUpdateFailure(() => id, execute))).toBe('initial_update_failed');
    expect(execute).not.toHaveBeenCalled();
  });

  it('falls back safely when journal or systemd lookup fails', () => {
    const fail = () => { throw new Error(sensitive); };
    expect(reasonCode(initialUpdateFailure(fail, fail))).toBe('initial_update_failed');
    expect(reasonCode(initialUpdateFailure(() => invocation, fail))).toBe('initial_update_failed');
  });

  it('never prints raw messages, bearer, key, response or journal material', () => {
    const poisoned = new PassthroughFailure('digest_mismatch', sensitive);
    poisoned.reason = sensitive;
    const log = vi.fn();
    const errors = [new Error(sensitive), { reason: sensitive }, poisoned,
      new PassthroughFailure({ toString: () => sensitive }),
      new PassthroughFailure('token_refused:403\n'),
      new PassthroughFailure(sensitive), updaterFailure(`agent-passthrough update failed: token_refused:403/${sensitive}`),
      updaterFailure(`agent-passthrough update failed: digest_mismatch ${sensitive}`),
      updaterFailure(`agent-passthrough update failed: release_refused:403/no_live_grant`),
      updaterFailure(`agent-passthrough update failed: token_refused:999/no_live_grant`)];
    for (const error of errors) {
      Object.assign(error, { token: sensitive, privateKey: sensitive, stderr: `Bearer ${sensitive}` });
      reportFailure('agent-passthrough update failed', error, 'update_failed', log);
      reportFailure('Agent passthrough install failed', error, 'install_failed', log);
    }
    const output = log.mock.calls.flat().join('\n');
    expect(output).not.toContain(sensitive);
    expect(output).not.toMatch(/Bearer|privateKey|stderr/);
    expect(output.split('\n').every(line => /: (update_failed|install_failed|initial_update_failed)$/.test(line))).toBe(true);
  });

  it.each([
    ['update', ['unexpected'], 'agent-passthrough update failed: root_required'],
    ['install', [], 'Agent passthrough install failed: usage_invalid'],
    ['install', ['--dry-run', '/nonexistent/config.json'], 'Agent passthrough install failed: config_invalid'],
  ])('CLI %s emits only a fixed reason and exits nonzero', (script, args, expected) => {
    const result = spawnSync(process.execPath, [`deploy/agent-passthrough/${script}.mjs`, ...args], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe(expected);
  });

  it('installer CLI hides malformed config contents', async () => {
    const path = join(root, 'config.json');
    await writeFile(path, sensitive);
    const result = spawnSync(process.execPath, ['deploy/agent-passthrough/install.mjs', '--dry-run', path], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('Agent passthrough install failed: config_invalid');
    expect(result.stderr).not.toContain(sensitive);
  });
});

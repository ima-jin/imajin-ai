import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ load: vi.fn(), seal: vi.fn(), guard: vi.fn(), mint: vi.fn(), jwt: vi.fn(), registration: vi.fn() }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({ readConnectorRegistration: mocks.registration }));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: mocks.load, sealAndStoreV2: mocks.seal }));
vi.mock('@/src/lib/kernel/connector-connection-status', () => ({ assertConnectionNotRemoved: mocks.guard }));
vi.mock('../org-provisioning', () => ({ mintInstallationToken: mocks.mint, mintAppJwt: mocks.jwt }));
import { connectionInstallationToken, installationCredential, installationField, sealInstallation } from '../installation';

const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
let credential: { appId: string; installationId: string; privateKeyPem: string };
let owner: string;
let token: string;
beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  owner = `did:imajin:${randomBytes(8).toString('hex')}`;
  token = randomBytes(32).toString('hex');
  credential = { appId: '123', installationId: '456', privateKeyPem };
  mocks.load.mockImplementation(async () => JSON.stringify(credential));
  mocks.mint.mockImplementation(async () => ({ token, expiresAtMs: Date.now() + 3600_000 }));
  mocks.jwt.mockResolvedValue(randomBytes(32).toString('hex'));
  mocks.registration.mockImplementation(async (did, _provider, slot) => ({
    status: 'active', loadedByDid: 'admin', loadedAt: new Date(), sealedKeyField: installationField(did, slot),
  }));
});

describe('org App installation custody', () => {
  it.each([null, {}, { appId: 123 }, { appId: '../app', installationId: '1', privateKeyPem },
    { appId: '1', installationId: '../install', privateKeyPem },
    { appId: '1', installationId: '2', privateKeyPem: 'invalid' },
    { appId: '1', installationId: '2', privateKeyPem: 'x'.repeat(16385) }])(
    'rejects malformed credentials without retaining raw input %#', value => {
      expect(installationCredential(value)).toBeNull();
    },
  );
  it('refuses non-RSA keys', () => {
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(installationCredential({ ...credential, privateKeyPem: key })).toBeNull();
  });
  it('refuses undersized RSA keys', () => {
    const key = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    expect(installationCredential({ ...credential, privateKeyPem: key })).toBeNull();
  });
  it.each([
    { token: '', expiresAtMs: Date.now() + 3600_000 },
    { token: 'invalid-fixture', expiresAtMs: 0 },
    { token: 'invalid-fixture', expiresAtMs: Number.NaN },
  ])('never caches an invalid minted credential %#', async value => {
    mocks.mint.mockResolvedValue(value);
    await expect(connectionInstallationToken(owner, 'work')).rejects.toThrow('github_installation_unavailable');
  });
  it.each([
    undefined, { status: 'removed' }, { status: 'revoked' }, { status: 'active', orgSuspendedAt: new Date() },
    { status: 'active', expiresAt: new Date(0) }, { status: 'active', revokedAt: new Date() },
  ])('refuses inactive or unprovenanced registrations before cache lookup %#', async row => {
    await connectionInstallationToken(owner, 'work');
    mocks.load.mockClear();
    mocks.registration.mockResolvedValue(row);
    await expect(connectionInstallationToken(owner, 'work')).rejects.toThrow('github_installation_unavailable');
    expect(mocks.load).not.toHaveBeenCalled();
  });
  it('coalesces concurrent mints, caches by expiry and rechecks custody before cached use', async () => {
    expect(await Promise.all(Array.from({ length: 12 }, () => connectionInstallationToken(owner, 'work'))))
      .toEqual(Array(12).fill(token));
    expect(mocks.mint).toHaveBeenCalledTimes(1);
    expect(mocks.load).toHaveBeenCalledTimes(12);
    expect(await connectionInstallationToken(owner, 'work')).toBe(token);
    mocks.load.mockResolvedValue(undefined);
    await expect(connectionInstallationToken(owner, 'work')).rejects.toThrow('github_installation_unavailable');
    expect(mocks.mint).toHaveBeenCalledTimes(1);
  });
  it('does not cross owners, slots or credential rotations', async () => {
    await connectionInstallationToken(owner, 'work');
    await connectionInstallationToken(owner, 'other');
    await connectionInstallationToken(`${owner}-other`, 'work');
    credential = { ...credential, installationId: '789' };
    await connectionInstallationToken(owner, 'work');
    expect(mocks.mint).toHaveBeenCalledTimes(4);
  });
  it('retries a failed mint rather than caching it', async () => {
    mocks.mint.mockRejectedValueOnce(new Error('unavailable'));
    await expect(connectionInstallationToken(owner, 'work')).rejects.toThrow('unavailable');
    expect(await connectionInstallationToken(owner, 'work')).toBe(token);
    expect(mocks.mint).toHaveBeenCalledTimes(2);
  });
  it('refreshes near-expiry tokens', async () => {
    mocks.mint.mockResolvedValueOnce({ token, expiresAtMs: Date.now() + 60_000 });
    await connectionInstallationToken(owner, 'work');
    await connectionInstallationToken(owner, 'work');
    expect(mocks.mint).toHaveBeenCalledTimes(2);
  });
  it('refuses removed slots before custody', async () => {
    mocks.guard.mockRejectedValue(new Error('removed'));
    await expect(connectionInstallationToken(owner, 'work')).rejects.toThrow('removed');
    expect(mocks.load).not.toHaveBeenCalled();
  });
  it.each([
    { status: 404 },
    { status: 200, body: { id: 456, app_id: 123, account: { type: 'User' } } },
    { status: 200, body: { id: 789, app_id: 123, account: { type: 'Organization' } } },
    { status: 200, body: { id: 456, app_id: 789, account: { type: 'Organization' } } },
    { status: 200, body: { id: 456, app_id: 123, account: { type: 'Organization' }, suspended_at: 'now' } },
  ])('refuses a foreign, suspended or non-org installation %#', async ({ status, body }) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body ?? {}, { status })));
    await expect(sealInstallation(owner, 'work', credential)).rejects.toThrow('github_installation_unavailable');
    expect(mocks.seal).not.toHaveBeenCalled();
  });
  it('seals exactly one verified installation per owner/slot and returns only display identity', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      id: 456, app_id: 123, account: { type: 'Organization', login: 'artifactadsinc' }, suspended_at: null,
    })));
    expect(await sealInstallation(owner, 'work', credential)).toEqual({ accountLogin: 'artifactadsinc', installationId: '456' });
    expect(mocks.seal).toHaveBeenCalledWith(installationField(owner, 'work'), JSON.stringify(credential));
  });
  it('keeps a verified installation connected when GitHub omits its login', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      id: 456, app_id: 123, account: { type: 'Organization' },
    })));
    expect(await sealInstallation(owner, 'work', credential)).toEqual({ accountLogin: null, installationId: '456' });
    expect(mocks.seal).toHaveBeenCalledOnce();
  });
});

import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  auth: vi.fn(), admin: vi.fn(), parse: vi.fn(), seal: vi.fn(), sign: vi.fn(), insert: vi.fn(), register: vi.fn(),
  status: vi.fn(), scopes: vi.fn(),
}));
vi.mock('@/src/lib/vault', () => ({ vaultFieldStatus: m.status }));
vi.mock('@/src/lib/github/scope-manifest', () => ({ readActiveGitHubScopes: m.scopes }));
vi.mock('@imajin/auth', () => ({
  requireAuth: m.auth, resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/auth/agent-employee', () => ({ isOrgServiceAdmin: m.admin }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: m.sign }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({ recordConnectorRegistration: m.register }));
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: m.insert }) }, attestations: {} }));
vi.mock('../installation', () => ({
  installationCredential: m.parse, sealInstallation: m.seal,
  installationField: (owner: string, slot: string) => `${owner}:${slot}`,
}));
import { GET, POST } from '@/app/github/api/installations/route';

const human = { id: 'human', subtype: 'human', actingAs: 'org' };
const credential = () => ({ appId: '123', installationId: '456', privateKeyPem: randomBytes(32).toString('hex') });
const request = (body: unknown = { ...credential(), slot: 'work' }, headers: Record<string, string> = {}) =>
  new Request('https://kernel.test/github/api/installations', { method: 'POST', headers, body: JSON.stringify(body) });
beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue({ identity: human });
  m.admin.mockResolvedValue(true);
  m.parse.mockImplementation(value => value);
  m.seal.mockResolvedValue({ accountLogin: 'artifactadsinc', installationId: '456' });
  m.sign.mockResolvedValue({ id: 'audit' });
  m.status.mockResolvedValue('ready');
  m.scopes.mockResolvedValue(['github:read']);
});
describe('org installation setup route', () => {
  it('returns only non-secret status for the verified org and exact slot', async () => {
    const response = await GET(new Request('https://kernel.test/github/api/installations?slot=work'));
    expect(await response.json()).toEqual({ ownerDid: 'org', slot: 'work', canManage: true,
      credentialStatus: 'ready', activeScopes: ['github:read'] });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(m.status).toHaveBeenCalledWith('org:work');
    expect(m.seal).not.toHaveBeenCalled();
  });
  it('does not expose status to a non-admin or invalid slot', async () => {
    m.admin.mockResolvedValueOnce(false);
    expect((await GET(new Request('https://kernel.test/github/api/installations'))).status).toBe(403);
    expect((await GET(new Request('https://kernel.test/github/api/installations?slot=../invalid'))).status).toBe(400);
    expect(m.status).not.toHaveBeenCalled();
  });
  it('owns the installation as the verified acting org, never the personal session DID', async () => {
    const value = credential();
    const response = await POST(request({ ...value, slot: 'work', ownerDid: 'stranger' }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ slot: 'work', audienceDid: 'did:imajin:github-installation:work' });
    expect(m.seal).toHaveBeenCalledWith('org', 'work', expect.objectContaining(value));
    expect(m.register).toHaveBeenCalledWith(expect.objectContaining({
      ownerDid: 'org', slot: 'work', accountLogin: 'artifactadsinc', installationId: '456',
    }));
    expect(JSON.stringify(m.register.mock.calls)).not.toContain(value.privateKeyPem);
    expect(m.admin).toHaveBeenCalledWith('org', 'human', 'github');
    expect(m.sign).toHaveBeenCalledWith(expect.objectContaining({
      subjectDid: 'org', payload: expect.objectContaining({ actorDid: 'human', ownerDid: 'org' }),
    }));
    expect(JSON.stringify(m.sign.mock.calls)).not.toContain(value.privateKeyPem);
  });
  it.each([
    { ...human, actingAs: undefined }, { ...human, actingFor: 'org' },
    { ...human, subtype: 'agent' }, { ...human, subtype: undefined },
  ])('denies personal, delegated and non-human sessions %#', async identity => {
    m.auth.mockResolvedValue({ identity });
    expect((await POST(request())).status).toBe(403);
    expect(m.seal).not.toHaveBeenCalled();
  });
  it('does not turn an agent bearer plus a cookie into custody authority', async () => {
    expect((await POST(request({}, { Authorization: 'Bearer synthetic' }))).status).toBe(403);
    expect(m.auth).not.toHaveBeenCalled();
  });
  it('denies unauthenticated sessions and removed or ordinary members', async () => {
    m.auth.mockResolvedValueOnce({ error: 'missing', status: 401 });
    expect((await POST(request())).status).toBe(401);
    m.admin.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(403);
    expect(m.seal).not.toHaveBeenCalled();
  });
  it.each([null, 1, '../slot', '', 'UPPER', 'x'.repeat(65)])('rejects invalid slot %s', async slot => {
    expect((await POST(request({ ...credential(), slot }))).status).toBe(400);
    expect(m.seal).not.toHaveBeenCalled();
  });
  it('rejects invalid credentials before audit and custody', async () => {
    m.parse.mockReturnValue(null);
    expect((await POST(request())).status).toBe(400);
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.seal).not.toHaveBeenCalled();
  });
  it.each(['sign', 'insert'])('refuses setup before custody on %s failure', async stage => {
    m[stage as 'sign' | 'insert'].mockRejectedValue(new Error('unavailable'));
    expect((await POST(request())).status).toBe(400);
    expect(m.seal).not.toHaveBeenCalled();
  });
  it('never returns or logs credential-bearing errors', async () => {
    const value = credential();
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    m.seal.mockRejectedValue(new Error(value.privateKeyPem));
    const response = await POST(request(value));
    expect(await response.text()).not.toContain(value.privateKeyPem);
    expect(logger).not.toHaveBeenCalled();
    logger.mockRestore();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';

const { auth, select, read, limit, where, token, bindings } = vi.hoisted(() => ({
  auth: vi.fn(), select: vi.fn(), read: vi.fn(), limit: vi.fn(), where: vi.fn(), token: vi.fn(), bindings: vi.fn(),
}));
vi.mock('../instance-bindings', () => ({ instanceBindings: bindings }));
vi.mock('@/src/lib/github/org-provisioning', () => ({ tryGetInstallationToken: token }));
vi.mock('@imajin/auth', () => ({ requireAppAuth: auth }));
vi.mock('node:fs/promises', () => ({ readFile: read }));
vi.mock('drizzle-orm', () => ({
  eq: (field: string, value: unknown) => ({ eq: [field, value] }),
  ne: (field: string, value: unknown) => ({ ne: [field, value] }),
  and: (...conditions: unknown[]) => ({ and: conditions }),
}));
vi.mock('@/src/db', () => ({
  db: { select }, identities: { id: 'identity', subtype: 'subtype' },
  agentProvisions: { agentDid: 'agent', servingDid: 'owner', status: 'status' },
  attestations: { id: 'attestation', issuerDid: 'issuer', subjectDid: 'subject', type: 'type',
    delegatorDid: 'delegator', revokedAt: 'revokedAt', expiresAt: 'expiresAt' },
}));
let release: typeof import('../passthrough-release');
let GET: typeof import('@/app/auth/api/agents/passthrough/release/route').GET;
let artifactGET: typeof import('@/app/auth/api/agents/passthrough/release/[sha]/artifact/route').GET;
const RELEASE_PATH = '/auth/api/agents/passthrough/release';
const authorizePassthroughAgent = (request: Request) => release.authorizePassthroughAgent(request);
const approvedPassthroughRelease = () => release.approvedPassthroughRelease();
const productionReleaseSha = () => release.productionReleaseSha();

const sha = 'a'.repeat(40);
const artifact = Buffer.from('prebuilt compressed module');
const metadata = { sha, sha256: createHash('sha256').update(artifact).digest('hex'), bytes: artifact.length };
const request = () => new Request('https://kernel.example' + RELEASE_PATH, { headers: { Authorization: 'Bearer test-caller' } });
const ctx = (value = sha) => ({ params: Promise.resolve({ sha: value }) });
const agentAuth = { appDid: 'did:imajin:agent', userDid: 'did:imajin:agent', attestationId: 'att_agent' };
const agentGrant = { delegatorDid: 'did:imajin:org', revokedAt: null, expiresAt: null };

function authorizeWith(grant: unknown = agentGrant, provisions: unknown[] = [{ id: 'provision' }]) {
  limit.mockReset().mockResolvedValueOnce([{ id: agentAuth.appDid }])
    .mockResolvedValueOnce(grant ? [grant] : []).mockResolvedValueOnce(provisions);
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  token.mockResolvedValue(null);
  bindings.mockResolvedValue([]);
  release = await import('../passthrough-release');
  ({ GET } = await import('@/app/auth/api/agents/passthrough/release/route'));
  ({ GET: artifactGET } = await import('@/app/auth/api/agents/passthrough/release/[sha]/artifact/route'));
  auth.mockResolvedValue({ appAuth: agentAuth });
  where.mockReturnValue({ limit });
  select.mockReturnValue({ from: () => ({ where }) });
  authorizeWith();
  read.mockImplementation(async path => String(path).endsWith('.json') ? JSON.stringify(metadata) : artifact);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([{ id: 10, environment: 'production', sha }]))
    .mockResolvedValueOnce(Response.json([{ state: 'success' }])));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('production lookup cache', () => {
  const expire = () => vi.advanceTimersByTime(5 * 60_000);
  const seedEtags = () => vi.mocked(fetch).mockReset()
    .mockResolvedValueOnce(Response.json([{ id: 10, environment: 'production', sha }], { headers: { ETag: '"deployments"' } }))
    .mockResolvedValueOnce(Response.json([{ state: 'success' }], { headers: { ETag: '"status"' } }));

  it('reuses a fresh approval across concurrent and subsequent box checks', async () => {
    expect(await Promise.all([productionReleaseSha(), productionReleaseSha()])).toEqual([sha, sha]);
    expect(await productionReleaseSha()).toBe(sha);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(token).toHaveBeenCalledTimes(1);
  });
  it('uses the vault-backed installation token only in GitHub request headers', async () => {
    const credential = randomUUID();
    token.mockResolvedValue(credential);
    await productionReleaseSha();
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).not.toContain(credential);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${credential}` });
    }
  });
  it('allows cached public reads when the kernel credential is absent', async () => {
    await productionReleaseSha();
    await productionReleaseSha();
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(init?.headers).not.toHaveProperty('Authorization');
    }
  });
  it('revalidates both lists after TTL and reuses 304 bodies without parsing JSON', async () => {
    vi.useFakeTimers();
    seedEtags();
    await productionReleaseSha();
    expire();
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 304 }));
    expect(await productionReleaseSha()).toBe(sha);
    expect(fetch).toHaveBeenNthCalledWith(3, expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ 'If-None-Match': '"deployments"' }) }));
    expect(fetch).toHaveBeenNthCalledWith(4, expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ 'If-None-Match': '"status"' }) }));
    expect(await productionReleaseSha()).toBe(sha);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('observes a changed latest status even when the deployment listing is unchanged', async () => {
    vi.useFakeTimers();
    seedEtags();
    await productionReleaseSha();
    expire();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json([{ state: 'inactive' }]));
    await expect(productionReleaseSha()).rejects.toThrow('No production-approved');
  });
  it('replaces an expired approval when GitHub returns a new deployment', async () => {
    vi.useFakeTimers();
    await productionReleaseSha();
    expire();
    const nextSha = 'b'.repeat(40);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json([{ id: 11, environment: 'production', sha: nextSha }]))
      .mockResolvedValueOnce(Response.json([{ state: 'success' }]));
    expect(await productionReleaseSha()).toBe(nextSha);
  });
  it('rejects an unexpected 304 without a cached body, then permits retry', async () => {
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(new Response(null, { status: 304 }));
    await expect(productionReleaseSha()).rejects.toThrow('lookup unavailable');
    seedEtags();
    expect(await productionReleaseSha()).toBe(sha);
  });
  it('never extends an expired approval on provider failure', async () => {
    vi.useFakeTimers();
    await productionReleaseSha();
    expire();
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 403 }));
    await expect(productionReleaseSha()).rejects.toThrow('lookup unavailable');
    await expect(productionReleaseSha()).rejects.toThrow('lookup unavailable');
  });
  it('does not downgrade vault or mint failures to unauthenticated requests', async () => {
    token.mockRejectedValue(new Error('credential unavailable'));
    await expect(productionReleaseSha()).rejects.toThrow('credential unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a non-list response', async () => {
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json({}));
    await expect(productionReleaseSha()).rejects.toThrow('Invalid production deployment response');
  });
});

describe('provisioned-agent release boundary', () => {
  it('admits an instance agent bound to its signed authorization delegator', async () => {
    authorizeWith(agentGrant, []);
    bindings.mockResolvedValue([{ ownerDid: agentGrant.delegatorDid }]);
    expect((await GET(request())).status).toBe(200);
    expect(bindings).toHaveBeenCalledWith({ agentDid: agentAuth.appDid });
  });
  it.each([[], [{ ownerDid: 'did:imajin:other' }], [{ ownerDid: agentGrant.delegatorDid }, { ownerDid: agentGrant.delegatorDid }]])(
    'refuses destroyed, foreign or ambiguous instance bindings %j', async (...rows) => {
      authorizeWith(agentGrant, []);
      bindings.mockResolvedValue(rows);
      expect((await GET(request())).status).toBe(403);
      expect(read).not.toHaveBeenCalled();
    },
  );
  it('fails closed when instance history verification is unavailable', async () => {
    authorizeWith(agentGrant, []);
    bindings.mockRejectedValue(new Error('invalid instance signature'));
    await expect(GET(request())).rejects.toThrow('invalid instance signature');
    expect(read).not.toHaveBeenCalled();
  });
  it('returns 401 without agent Authorization and never reads authority or files', async () => {
    const response = await GET(new Request('https://kernel.example'));
    expect(response.status).toBe(401);
    expect(auth).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([401, 403, 503])('preserves canonical auth refusal %i', async status => {
    auth.mockResolvedValue({ error: 'refused', status });
    expect(await authorizePassthroughAgent(request())).toBe(status);
    expect(select).not.toHaveBeenCalled();
  });
  it('refuses service tokens', async () => {
    auth.mockResolvedValue({ appAuth: { isServiceToken: true } });
    expect((await GET(request())).status).toBe(403);
  });
  it('refuses non-agent callers and spoofed agent selectors', async () => {
    limit.mockReset().mockResolvedValue([]);
    expect((await GET(request())).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('refuses an unmatched provision even with a still-valid JWT', async () => {
    authorizeWith(agentGrant, []);
    expect((await GET(request())).status).toBe(403);
    expect(where.mock.lastCall![0]).toEqual({ and: [
      { eq: ['agent', agentAuth.appDid] }, { eq: ['owner', agentGrant.delegatorDid] }, { ne: ['status', 'revoked'] },
    ] });
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    null, { ...agentGrant, delegatorDid: null }, { ...agentGrant, delegatorDid: '' },
    { ...agentGrant, revokedAt: new Date() }, { ...agentGrant, expiresAt: new Date(0) },
  ])('refuses missing, unbound or non-live source authorization %j', async grant => {
    authorizeWith(grant);
    expect((await GET(request())).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { userDid: 'did:imajin:owner' }, { userDid: '' }, { attestationId: '' },
  ])('requires the agent self-token and its source authorization %j', async patch => {
    auth.mockResolvedValue({ appAuth: { ...agentAuth, ...patch } });
    expect((await GET(request())).status).toBe(403);
    expect(select).not.toHaveBeenCalled();
  });
  it.each(['did:imajin:person', 'did:imajin:org'])('binds self-authorization to serving owner %s, not a header', async owner => {
    authorizeWith({ ...agentGrant, delegatorDid: owner });
    const headers = { Authorization: 'Bearer test-caller', 'x-acting-as': 'did:imajin:unrelated' };
    expect((await GET(new Request('https://kernel.example', { headers }))).status).toBe(200);
    expect(where.mock.lastCall![0]).toEqual({ and: [
      { eq: ['agent', agentAuth.appDid] }, { eq: ['owner', owner] }, { ne: ['status', 'revoked'] },
    ] });
  });
  it('returns the exact production-approved SHA/digest, never an independently configured latest', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...metadata, format: 'mjs.gz', artifactPath: `${RELEASE_PATH}/${sha}/artifact` });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(auth).toHaveBeenCalledWith(expect.any(Request), { service: 'auth' });
    expect(where.mock.calls.map(call => call[0])).toEqual([
      { and: [{ eq: ['identity', 'did:imajin:agent'] }, { eq: ['subtype', 'agent'] }] },
      { and: [{ eq: ['attestation', 'att_agent'] }, { eq: ['issuer', agentAuth.appDid] },
        { eq: ['subject', agentAuth.appDid] }, { eq: ['type', 'app.authorized'] }] },
      { and: [{ eq: ['agent', 'did:imajin:agent'] }, { eq: ['owner', 'did:imajin:org'] }, { ne: ['status', 'revoked'] }] },
    ]);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('environment=production'), expect.objectContaining({ redirect: 'error', cache: 'no-store' }));
  });
  it('uses newest status only; an old success cannot override a newer refusal', async () => {
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json([{ id: 10, environment: 'production', sha }]))
      .mockResolvedValueOnce(Response.json([{ state: 'failure' }, { state: 'success' }]));
    await expect(productionReleaseSha()).rejects.toThrow('No production');
  });
  it('uses an older active successful deployment if a newer attempt failed', async () => {
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json([
      { id: 11, environment: 'production', sha: 'b'.repeat(40) }, { id: 10, environment: 'production', sha },
    ])).mockResolvedValueOnce(Response.json([{ state: 'failure' }])).mockResolvedValueOnce(Response.json([{ state: 'success' }]));
    expect(await productionReleaseSha()).toBe(sha);
  });
  it.each([
    { id: -1, environment: 'production', sha }, { id: 1, environment: 'staging', sha },
    { id: 1, environment: 'production', sha: '../escape' },
  ])('fails closed on malformed deployment %j', async deployment => {
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(Response.json([deployment]));
    await expect(productionReleaseSha()).rejects.toThrow('Invalid production');
  });
  it('returns unavailable, not a release, on API failure', async () => {
    vi.mocked(fetch).mockReset().mockResolvedValue(new Response('', { status: 403 }));
    expect((await GET(request())).status).toBe(503);
  });
  it.each([{ sha: 'b'.repeat(40) }, { sha256: '0'.repeat(64) }, { bytes: 0 }])('rejects inconsistent artifact metadata %j', async patch => {
    read.mockImplementation(async path => String(path).endsWith('.json') ? JSON.stringify({ ...metadata, ...patch }) : artifact);
    await expect(approvedPassthroughRelease()).rejects.toThrow('metadata mismatch');
  });
  it('serves approved bytes without a redirect or credentials in metadata', async () => {
    const response = await artifactGET(request(), ctx());
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(artifact);
    expect(response.headers.get('x-artifact-sha256')).toBe(metadata.sha256);
  });
  it('authenticates artifact downloads too', async () => {
    expect((await artifactGET(new Request('https://kernel.example'), ctx())).status).toBe(401);
  });
  it('refuses artifact bytes when the provision does not bind the authorization owner', async () => {
    authorizeWith(agentGrant, []);
    expect((await artifactGET(request(), ctx())).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });
  it('refuses invalid artifact paths before filesystem access', async () => {
    expect((await artifactGET(request(), ctx('../escape'))).status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });
  it('refuses an artifact no longer production-approved', async () => {
    expect((await artifactGET(request(), ctx('b'.repeat(40)))).status).toBe(409);
  });
});

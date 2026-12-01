import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { auth, select, read, limit, where } = vi.hoisted(() => ({
  auth: vi.fn(), select: vi.fn(), read: vi.fn(), limit: vi.fn(), where: vi.fn(),
}));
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
}));
import { authorizePassthroughAgent, approvedPassthroughRelease, productionReleaseSha, RELEASE_PATH } from '../passthrough-release';
import { GET } from '@/app/auth/api/agents/passthrough/release/route';
import { GET as artifactGET } from '@/app/auth/api/agents/passthrough/release/[sha]/artifact/route';

const sha = 'a'.repeat(40);
const artifact = Buffer.from('prebuilt compressed module');
const metadata = { sha, sha256: createHash('sha256').update(artifact).digest('hex'), bytes: artifact.length };
const request = () => new Request('https://kernel.example' + RELEASE_PATH, { headers: { Authorization: 'Bearer test-caller' } });
const ctx = (value = sha) => ({ params: Promise.resolve({ sha: value }) });

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ appAuth: { appDid: 'did:imajin:agent', userDid: 'did:imajin:org' } });
  where.mockReturnValue({ limit });
  select.mockReturnValue({ from: () => ({ where }) });
  limit.mockResolvedValueOnce([{ id: 'did:imajin:agent' }]).mockResolvedValueOnce([{ id: 'provision' }]);
  read.mockImplementation(async path => String(path).endsWith('.json') ? JSON.stringify(metadata) : artifact);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([{ id: 10, environment: 'production', sha }]))
    .mockResolvedValueOnce(Response.json([{ state: 'success' }])));
});
afterEach(() => vi.unstubAllGlobals());

describe('provisioned-agent release boundary', () => {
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
  it('refuses revoked or foreign-owner provisions even with a still-valid JWT', async () => {
    limit.mockReset().mockResolvedValueOnce([{ id: 'did:imajin:agent' }]).mockResolvedValueOnce([]);
    expect((await GET(request())).status).toBe(403);
  });
  it('returns the exact production-approved SHA/digest, never an independently configured latest', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...metadata, format: 'mjs.gz', artifactPath: `${RELEASE_PATH}/${sha}/artifact` });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(auth).toHaveBeenCalledWith(expect.any(Request), { service: 'auth' });
    expect(where.mock.calls.map(call => call[0])).toEqual([
      { and: [{ eq: ['identity', 'did:imajin:agent'] }, { eq: ['subtype', 'agent'] }] },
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
  it('refuses invalid artifact paths before filesystem access', async () => {
    expect((await artifactGET(request(), ctx('../escape'))).status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });
  it('refuses an artifact no longer production-approved', async () => {
    expect((await artifactGET(request(), ctx('b'.repeat(40)))).status).toBe(409);
  });
});

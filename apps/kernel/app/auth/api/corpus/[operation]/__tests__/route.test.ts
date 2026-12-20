import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { authorizeCorpusOwner, resolveCorpusDid } from '@/src/lib/kernel/corpus-owner';
import { corpusAccessClaimHeader } from '@/src/lib/kernel/corpus-access-claim';
import { recordCorpusAccess as emitMechanicalAttestation } from '@/src/lib/kernel/corpus-audit';
import { introspectGrant } from '@/src/lib/auth/grants';
import { GET, POST, DELETE } from '../route';

vi.mock('@imajin/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/auth')>(), requireAuth: vi.fn(),
}));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: vi.fn() }));
vi.mock('@/src/lib/kernel/corpus-owner', () => ({
  authorizeCorpusOwner: vi.fn(), resolveCorpusDid: vi.fn(), grantedCorpusOwners: vi.fn(async () => []),
  memberCorpusOwners: vi.fn(async () => []),
}));
vi.mock('@/src/lib/kernel/corpus-access-claim', () => ({
  corpusAccessClaimHeader: vi.fn(async () => 'Imajin-Claim test-fixture'),
}));
vi.mock('@/src/lib/kernel/corpus-audit', () => ({
  recordCorpusAccess: vi.fn(),
}));

const fetchMock = vi.fn();
const caller = 'did:imajin:agent';
const target = 'did:imajin:org';
const context = (operation: string) => ({ params: Promise.resolve({ operation }) });
function request(method: string, operation: string, body?: unknown) {
  return new NextRequest(`http://localhost/auth/api/corpus/${operation}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function identity(overlay: Record<string, unknown> = {}) {
  vi.mocked(requireAuth).mockResolvedValue({ identity: { id: caller, ...overlay } } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  identity();
  vi.mocked(authorizeCorpusOwner).mockResolvedValue(true);
  vi.mocked(resolveCorpusDid).mockImplementation(async (source, did) => source.startsWith('github:') ? target : did);
  vi.mocked(emitMechanicalAttestation).mockResolvedValue();
  vi.mocked(introspectGrant).mockResolvedValue({ authorized: false });
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => Response.json({
    results: [{ url: 'https://github.com/ima-jin/imajin-ai/issues/1726', evidence: [] }],
    totalHits: 1, tokensUsed: 0,
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('kernel corpus routes', () => {
  it.each([{}, { actingAs: target }])('searches decisions as the verified identity: %j', async overlay => {
    identity(overlay);
    const did = 'actingAs' in overlay ? target : caller;
    const body = { kind: 'decision', query: 'corpus owner' };
    const response = await POST(request('POST', 'search', body), context('search'));
    expect(response.status).toBe(200);
    expect(corpusAccessClaimHeader).toHaveBeenCalledWith(did, 'corpus:read', did);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(body);
  });

  it.each([null, '', 'thread', 1, []])('refuses invalid decision kind %j', async kind => {
    const response = await POST(request('POST', 'search', { query: 'corpus owner', kind }), context('search'));
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires authentication before invoking a corpus operation', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ error: 'Unauthorized', status: 401 });
    expect((await POST(request('POST', 'search', { query: 'ruling' }), context('search'))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403])('preserves auth refusal %s without a personal fallback', async status => {
    vi.mocked(requireAuth).mockResolvedValue({ error: 'Not authorized to act as this group', status });
    expect((await GET(request('GET', 'status'), context('status'))).status).toBe(status);
    expect(requireAuth).toHaveBeenCalledWith(expect.anything(), { service: 'auth' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 403 naming corpus:read when the target has not granted access', async () => {
    vi.mocked(authorizeCorpusOwner).mockResolvedValue(false);
    const response = await POST(request('POST', 'search', { query: 'ruling', onBehalfOf: target }), context('search'));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('corpus:read');
    expect(authorizeCorpusOwner).toHaveBeenCalledWith(caller, target, 'corpus:read');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(corpusAccessClaimHeader).not.toHaveBeenCalled();
  });

  it.each(['POST', 'DELETE'])('refuses a read-only grant on source mutation %s', async method => {
    vi.mocked(authorizeCorpusOwner).mockImplementation(async (_caller, _target, scope) => scope === 'corpus:read');
    const operation = method === 'POST' ? 'sources' : 'source';
    const handler = method === 'POST' ? POST : DELETE;
    const response = await handler(request(method, operation, { onBehalfOf: target, source: 'github:ima-jin/imajin-ai' }), context(operation));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('corpus:write');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns linked evidence using a target claim, never forwarding caller credentials', async () => {
    const response = await POST(request('POST', 'search', { query: 'ruling', onBehalfOf: target }), context('search'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ results: [{ url: 'https://github.com/ima-jin/imajin-ai/issues/1726' }] });
    expect(corpusAccessClaimHeader).toHaveBeenCalledWith(target, 'corpus:read', caller);
    expect(emitMechanicalAttestation).toHaveBeenCalledWith(expect.objectContaining({
      callerDid: caller, targetDid: target, tool: 'corpus_search',
    }));
  });

  it.each([{}, { actingAs: target }])('uses the verified personal or acting-as-org DID: %j', async overlay => {
    identity(overlay);
    const response = await GET(request('GET', 'status'), context('status'));
    expect(response.status).toBe(200);
    expect(corpusAccessClaimHeader).toHaveBeenCalledWith('actingAs' in overlay ? target : caller, 'corpus:read', 'actingAs' in overlay ? target : caller);
  });

  it('never treats coarse agent actingFor membership as a corpus grant', async () => {
    identity({ actingFor: target });
    vi.mocked(authorizeCorpusOwner).mockResolvedValue(false);
    const response = await GET(request('GET', `status?onBehalfOf=${target}`), context('status'));
    expect(response.status).toBe(403);
    expect(introspectGrant).toHaveBeenCalledWith({
      agentDid: caller, delegatorDid: target, targetDid: target, capability: 'corpus:read',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', 'sync', {}], ['POST', 'load', { source: 'x', documents: [] }],
    ['POST', 'sources', { source: 'github:ima-jin/imajin-ai' }],
    ['DELETE', 'source', { source: 'github:ima-jin/imajin-ai' }],
    ['GET', 'sources', undefined],
  ])('supports %s %s via the same grant/claim boundary', async (method, operation, body) => {
    const handler = { POST, GET, DELETE }[method as 'POST'];
    expect((await handler(request(method as string, operation as string, body), context(operation as string))).status).toBe(200);
  });

  it.each([null, [], 'text', 1])('rejects a non-object body %j', async body => {
    expect((await POST(request('POST', 'search', body), context('search'))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON', async () => {
    const req = new NextRequest('http://localhost/auth/api/corpus/search', { method: 'POST', body: '{' });
    expect((await POST(req, context('search'))).status).toBe(400);
  });
  it('refuses unknown arguments rather than forwarding credential material', async () => {
    expect((await POST(request('POST', 'search', { query: 'ruling', unexpected: true }), context('search'))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refuses malformed targets', async () => {
    expect((await GET(request('GET', 'status?onBehalfOf=not-a-did'), context('status'))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('maps required-argument validation to 400', async () => {
    expect((await POST(request('POST', 'search', {}), context('search'))).status).toBe(400);
  });
  it('does not expose internal failures', async () => {
    vi.mocked(authorizeCorpusOwner).mockRejectedValueOnce(new Error('private infrastructure detail'));
    const response = await GET(request('GET', 'status'), context('status'));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('private infrastructure detail');
  });
  it('rejects unknown operations', async () => {
    expect((await GET(request('GET', 'unknown'), context('unknown'))).status).toBe(404);
  });
});

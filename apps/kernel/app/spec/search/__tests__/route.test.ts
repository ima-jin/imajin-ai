import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { GET, OPTIONS } from '../route';

const mocks = vi.hoisted(() => ({
  discovery: vi.fn(), recipient: vi.fn(), kernel: vi.fn(), fetch: vi.fn(),
}));
vi.mock('@/src/lib/auth/reach-discovery', () => ({ resolveReachDiscovery: mocks.discovery }));
vi.mock('@/src/lib/access/reach-bearer', () => ({ resolveReachRecipient: mocks.recipient }));
vi.mock('@/app/api/spec/route', () => ({ GET: mocks.kernel }));
vi.mock('@/src/lib/jin/front-door', () => ({ publishedTopicLabels: () => ['Public topic'] }));

const kernelRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const principal = { id: 'did:imajin:person', metadata: { privateSentinel: 'PRIVATE_POLICY_SENTINEL' } };
const remoteYaml = 'openapi: 3.1.0\npaths:\n  /api/example:\n    post:\n      summary: Cross-service sentinel\n';

function get(params: string, headers?: Record<string, string>) {
  return GET(new NextRequest(`https://untrusted.example/spec/search${params}`, { headers }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, 'cwd').mockReturnValue(kernelRoot);
  mocks.discovery.mockResolvedValue({ principalDid: principal.id });
  mocks.recipient.mockResolvedValue(principal);
  mocks.kernel.mockImplementation(() => new Response(remoteYaml));
  mocks.fetch.mockImplementation(async () => new Response(remoteYaml));
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GET /spec/search', () => {
  it('searches real shipped specs and every standalone service with the public envelope', async () => {
    const response = await get('?q=Cross-service%20sentinel');
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.query).toBe('Cross-service sentinel');
    expect(body.count).toBe(body.results.length);
    expect(body.results.map((hit: { service: string }) => hit.service)).toEqual([
      'corpus', 'events', 'kernel', 'learn', 'market',
    ]);
    expect(body.unavailableServices).toEqual([]);
    expect(body.results[0]).toMatchObject({
      method: 'POST', path: '/api/example', summary: 'Cross-service sentinel',
      matchingFields: [{ field: '/summary', value: 'Cross-service sentinel' }],
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it.each([
    ['anonymous', {}],
    ['personal', { cookie: 'imajin_session=test-session' }],
    ['acting as org', { cookie: 'imajin_session=test-session', 'x-acting-as': 'did:imajin:org' }],
    ['invalid credentials', { authorization: 'Bearer invalid' }],
  ])('is public and identity-independent in %s context', async (_label, headers) => {
    const response = await get('?q=capability', headers);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.results.some((hit: { service: string }) => hit.service === 'auth')).toBe(true);
    expect(mocks.discovery).not.toHaveBeenCalled();
    expect(mocks.recipient).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.fetch.mock.calls)).not.toContain('test-session');
    expect(JSON.stringify(mocks.fetch.mock.calls)).not.toContain('did:imajin:org');
  });

  it.each(['', '?q=', '?q=%20%20', `?q=${'x'.repeat(201)}`])('rejects invalid q: %s', async (params) => {
    const response = await get(params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'q must contain 1 to 200 characters' });
    expect(mocks.kernel).not.toHaveBeenCalled();
    expect(mocks.discovery).not.toHaveBeenCalled();
  });

  it.each(['', '%20', 'x'.repeat(257)])('rejects invalid reach: %s', async (reach) => {
    const response = await get(`?q=reach&reach=${reach}`);
    expect(response.status).toBe(400);
    expect(mocks.discovery).not.toHaveBeenCalled();
  });

  it('accepts boundary lengths and trims a literal query', async () => {
    expect((await get(`?q=${'x'.repeat(200)}`)).status).toBe(200);
    const body = await (await get('?q=%20NoSuchOperationSentinel%20')).json();
    expect(body).toEqual({ query: 'NoSuchOperationSentinel', count: 0, results: [], unavailableServices: [] });
    expect((await get(`?q=reach&reach=${'x'.repeat(256)}`)).status).toBe(200);
  });

  it('keeps available results and names unavailable specs on upstream failure', async () => {
    mocks.fetch.mockRejectedValue(new Error('PRIVATE_REMOTE_SENTINEL'));
    const body = await (await get('?q=capability')).json();
    expect(body.count).toBeGreaterThan(0);
    expect(body.unavailableServices).toEqual(['corpus', 'events', 'learn', 'market']);
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REMOTE_SENTINEL');
  });

  it('returns a generic uncached 503 when the root spec is unavailable', async () => {
    mocks.kernel.mockImplementation(() => { throw new Error('PRIVATE_ROOT_SENTINEL'); });
    const response = await get('?q=health');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Spec search unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('reach-scoped search reuses the real #2595 projection', () => {
  it('returns exactly the three canonical recipient-bound operations, never the general catalogue', async () => {
    const response = await get('?q=reach&reach=person', {
      authorization: 'Bearer invalid', 'x-acting-as': 'did:imajin:other',
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.count).toBe(3);
    expect(body.results.map((hit: { path: string }) => hit.path)).toEqual([
      '/.well-known/agent/did%3Aimajin%3Aperson',
      '/auth/api/agents/did%3Aimajin%3Aperson/reach',
      '/auth/api/agents/did%3Aimajin%3Aperson/reach/{reachId}/status',
    ]);
    expect(mocks.discovery).toHaveBeenCalledWith('person');
    expect(mocks.recipient).toHaveBeenCalledWith(principal.id);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.kernel).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('PRIVATE_POLICY_SENTINEL');
    expect(JSON.stringify(body)).not.toContain('/api/grants');
    expect(JSON.stringify(body)).not.toContain('untrusted.example');
  });

  it('does not fall back to general specs on no matches', async () => {
    const body = await (await get('?q=capabilities&reach=person')).json();
    expect(body.count).toBe(0);
    expect(mocks.kernel).not.toHaveBeenCalled();
  });

  it('withholds unknown, disabled or ineligible reach recipients', async () => {
    mocks.discovery.mockResolvedValue(null);
    const response = await get('?q=reach&reach=unknown');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Reach recipient not found' });
    expect(mocks.recipient).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('withholds a recipient that disappeared after discovery', async () => {
    mocks.recipient.mockResolvedValue(null);
    expect((await get('?q=reach&reach=person')).status).toBe(404);
  });

  it('fails closed on reach resolution failure without general fallback', async () => {
    mocks.discovery.mockRejectedValue(new Error('PRIVATE_DB_SENTINEL'));
    const response = await get('?q=reach&reach=person');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Spec search unavailable' });
    expect(mocks.kernel).not.toHaveBeenCalled();
  });

  it('provides read-only public CORS preflight without reading any specs or identity', () => {
    const response = OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
    expect(mocks.kernel).not.toHaveBeenCalled();
    expect(mocks.discovery).not.toHaveBeenCalled();
  });
});

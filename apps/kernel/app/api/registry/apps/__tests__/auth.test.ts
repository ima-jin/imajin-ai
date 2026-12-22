import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  session: vi.fn(),
  fetch: vi.fn(),
  select: vi.fn(),
  where: vi.fn(),
  owners: vi.fn(),
}));
vi.mock('../../../../../../../packages/auth/src/session-resolver', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../../../packages/auth/src/session-resolver')>(),
  resolveSessionData: h.session,
}));
vi.mock('../../../../../../../packages/auth/src/internal-post', () => ({
  getVaultInternalApiKey: () => 'fixture-only',
}));
vi.mock('../../../../../../../packages/auth/src/internal-fetch.cjs', () => ({
  internalFetch: h.fetch,
  InternalFetchError: class extends Error {},
}));
vi.mock('@/src/db', () => ({
  registryApps: { id: 'id', ownerDid: 'ownerDid', status: 'status', visibility: 'visibility' },
  db: { select: h.select },
}));
vi.mock('drizzle-orm', () => ({
  eq: (...eq: unknown[]) => ({ eq }),
  and: (...and: unknown[]) => ({ and }),
  desc: (...desc: unknown[]) => ({ desc }),
}));
vi.mock('@/src/lib/kernel/app-visibility', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/kernel/app-visibility')>(),
  resolveAppOwnerDids: h.owners,
}));
vi.mock('@imajin/logger', () => ({
  withLogger: (_service: string, handler: unknown) => handler,
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));

import { GET, POST } from '../route';
import { GET as detail, PATCH, DELETE } from '../[appId]/route';

const AGENT = 'did:imajin:agent';
const ORG = 'did:imajin:org';
const PERSON = 'did:imajin:person';
const context = { params: Promise.resolve({ appId: 'app_org' }) };
const orgApp = { id: 'app_org', ownerDid: ORG, visibility: 'internal' };

function request(path = '?owner=me', method = 'GET', signedIn = true, actingAs: string | null = ORG) {
  const headers: Record<string, string> = {};
  if (signedIn) headers.cookie = 'imajin_session=fixture-only';
  if (actingAs) headers['X-Acting-As'] = actingAs;
  return new NextRequest(`https://node.test/api/registry/apps${path}`, { method, headers });
}

function authority(member: boolean, allowed: boolean) {
  h.fetch.mockImplementation(async (url: string) => {
    if (url.includes('/controllers/')) return Response.json({ valid: member, role: 'agent' });
    if (url.endsWith('/verify-delegation')) return Response.json({ allowed });
    throw new Error('Unexpected auth endpoint');
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AUTH_SERVICE_URL', 'https://auth.test');
  vi.stubEnv('AUTH_INTERNAL_API_KEY', 'fixture-only');
  h.session.mockResolvedValue({ did: AGENT, scope: 'actor', subtype: 'agent' });
  h.select.mockReturnValue({ from: () => ({ where: h.where }) });
  h.where.mockReturnValue({
    orderBy: () => ({ limit: () => ({ offset: async () => [orgApp] }) }),
  });
  h.owners.mockImplementation(async (did: string) => new Set([did]));
  authority(false, true);
});

afterEach(() => vi.unstubAllEnvs());

describe('registry owner lookup with real requireAuth', () => {
  it('reads org apps using a live delegation grant without membership', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ apps: [orgApp] });
    expect(h.where).toHaveBeenCalledWith({ and: [{ eq: ['ownerDid', ORG] }] });
    expect(h.fetch).toHaveBeenCalledWith('https://auth.test/api/internal/verify-delegation', expect.objectContaining({
      body: JSON.stringify({ agentDid: AGENT, principalDid: ORG }),
      cache: 'no-store',
    }));
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('refuses a non-member with no live grant without a personal fallback', async () => {
    authority(false, false);
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'Not authorized to act as this group' });
    expect(h.select).not.toHaveBeenCalled();
  });

  it('checks the live grant again on the next request', async () => {
    expect((await GET(request())).status).toBe(200);
    authority(false, false);
    expect((await GET(request())).status).toBe(403);
    expect(h.select).toHaveBeenCalledTimes(1);
  });

  it('uses the agent own DID without an acting selector', async () => {
    expect((await GET(request('?owner=me', 'GET', true, null))).status).toBe(200);
    expect(h.where).toHaveBeenCalledWith({ and: [{ eq: ['ownerDid', AGENT] }] });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('preserves no-session 401 and its real error before any authority lookup', async () => {
    const response = await GET(request('?owner=me', 'GET', false));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'Not authenticated', onboarding: expect.any(String) });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('preserves auth-service-unavailable 503 rather than masking it as 401', async () => {
    h.session.mockRejectedValue(new Error('Unavailable'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'Auth service unavailable' });
    expect(h.select).not.toHaveBeenCalled();
  });

  it.each([null, ORG])('uses a human session effective owner for context %s', async actingAs => {
    h.session.mockResolvedValue({ did: PERSON, scope: 'actor' });
    authority(true, false);
    expect((await GET(request('?owner=me', 'GET', true, actingAs))).status).toBe(200);
    expect(h.where).toHaveBeenCalledWith({ and: [{ eq: ['ownerDid', actingAs ?? PERSON] }] });
    expect(h.fetch.mock.calls.some(([url]) => url.endsWith('/verify-delegation'))).toBe(false);
  });

  it('keeps public discovery anonymous and independent of act-as', async () => {
    expect((await GET(request('', 'GET', false))).status).toBe(200);
    expect(h.where).toHaveBeenCalledWith({ and: [{ eq: ['status', 'active'] }, { eq: ['visibility', 'public'] }] });
    expect(h.session).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe('registry detail delegated read parity', () => {
  it.each(['private', 'internal'])('allows grant-only org context for %s detail', async visibility => {
    h.where.mockResolvedValue([{ ...orgApp, visibility }]);
    const response = await detail(request('/app_org'), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ownerDid: ORG });
  });

  it.each(['private', 'internal'])('conceals %s detail when the act-as grant is refused', async visibility => {
    h.where.mockResolvedValue([{ ...orgApp, visibility }]);
    authority(false, false);
    const response = await detail(request('/app_org'), context);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
    expect(h.owners).not.toHaveBeenCalled();
  });

  it('does not let a grant for a different org read internal owner details', async () => {
    h.where.mockResolvedValue([orgApp]);
    expect((await detail(request('/app_org', 'GET', true, 'did:imajin:other'), context)).status).toBe(404);
  });
});

describe.each([
  ['POST', (req: NextRequest) => POST(req)],
  ['PATCH', (req: NextRequest) => PATCH(req, context)],
  ['DELETE', (req: NextRequest) => DELETE(req, context)],
] as const)('registry %s auth errors without broader write authority', (method, handler) => {
  it('preserves the shared no-session status and error', async () => {
    const response = await handler(request('', method, false));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'Not authenticated' });
    expect(h.select).not.toHaveBeenCalled();
  });

  it('preserves act-as 403 even when the caller holds a read-eligible grant', async () => {
    const response = await handler(request('', method));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'Not authorized to act as this group' });
    expect(h.fetch.mock.calls.some(([url]) => url.endsWith('/verify-delegation'))).toBe(false);
    expect(h.select).not.toHaveBeenCalled();
  });

  it('preserves auth-service-unavailable status and error', async () => {
    h.session.mockRejectedValue(new Error('Unavailable'));
    const response = await handler(request('', method));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'Auth service unavailable' });
    expect(h.select).not.toHaveBeenCalled();
  });
});

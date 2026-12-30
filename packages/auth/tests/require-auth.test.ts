/**
 * Tests for `requireAuth`'s X-Acting-For branch (#1887): grants-first
 * resolution via `/auth/api/internal/verify-delegation`, falling back to
 * the legacy role='agent' membership check (`validateActingAs` against
 * `/api/groups/:groupDid/controllers/:controllerDid`) only when the
 * dual-read endpoint itself is unreachable or unconfigured.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setVaultInternalApiKey } from './support/internal-post-test-env';

const AGENT = 'did:imajin:jin';
const PRINCIPAL = 'did:imajin:ryan';
const SESSION_TOKEN = `${Buffer.from(JSON.stringify({ alg: 'EdDSA' })).toString('base64url')}.payload.signature`;
const INTERNAL_KEY = 'test-internal-key';
const ATTESTATION_KEY = 'test-attestation-key';

function sessionRequest(headers: Record<string, string> = {}): Request {
  return new Request('https://kernel.test/api/whatever', {
    headers: { cookie: `imajin_session=${SESSION_TOKEN}`, ...headers },
  });
}

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  process.env.AUTH_SERVICE_URL = 'https://auth.test';
  process.env.AUTH_INTERNAL_API_KEY = INTERNAL_KEY;
  setVaultInternalApiKey(ATTESTATION_KEY); // vault-sourced; never process.env (#2353 step 4)
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

describe('requireAuth — cookie-only session option', () => {
  it('fails closed at the shared gate and returns not-ready for combined selectors without confusing unauthenticated callers', async () => {
    const { validateActingAs, requireAuth } = await import('../src/require-auth');
    setVaultInternalApiKey(undefined);
    expect(await validateActingAs(PRINCIPAL, 'did:imajin:org')).toEqual({ valid: false, notReady: true });
    expect(fetchMock).not.toHaveBeenCalled();
    const anonymous = new Request('http://kernel.test/route', { headers: { 'x-acting-as': 'did:imajin:org' } });
    expect(await requireAuth(anonymous)).toMatchObject({ status: 401 });
    delete process.env.AUTH_INTERNAL_API_KEY;
    mockSessionOk();
    expect(await requireAuth(sessionRequest({ 'x-acting-as': 'did:imajin:org', 'x-acting-for': PRINCIPAL })))
      .toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it.each(['header', 'cookie'])('returns not-ready for unloaded act-as via %s, then recovers and still denies unauthorized groups', async via => {
    const { requireAuth, authErrorResponse } = await import('../src/require-auth');
    const { resolveEffectiveDid } = await import('../src/resolve-effective-did');
    const org = 'did:imajin:org';
    const request = () => sessionRequest(via === 'header'
      ? { 'x-acting-as': org }
      : { cookie: `imajin_session=${SESSION_TOKEN}; x-acting-as=${org}` });
    setVaultInternalApiKey(undefined);
    mockSessionOk(PRINCIPAL);
    const notReady = await requireAuth(request());
    expect(notReady).toEqual({ error: 'Kernel not ready: required vault credentials unavailable', status: 503 });
    if ('error' in notReady) expect(authErrorResponse(notReady).status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    mockSessionOk(PRINCIPAL);
    expect(await resolveEffectiveDid(request(), { scope: 'connections:read', service: 'connections' }))
      .toMatchObject({ ok: false, status: 503 });
    mockSessionOk(PRINCIPAL);
    expect(await requireAuth(sessionRequest())).toHaveProperty('identity.id', PRINCIPAL);
    setVaultInternalApiKey(ATTESTATION_KEY);
    mockSessionOk(PRINCIPAL);
    fetchMock.mockResolvedValueOnce(jsonResponse({ valid: true, role: 'owner' }));
    expect(await requireAuth(request())).toHaveProperty('identity.actingAs', org);
    mockSessionOk(PRINCIPAL);
    fetchMock.mockResolvedValueOnce(jsonResponse({ valid: false }));
    expect(await requireAuth(request())).toEqual({ error: 'Not authorized to act as this group', status: 403 });
  });
  it.each(['app+jwt', 'app-service+jwt'])('rejects %s even when placed in the session cookie', async (typ) => {
    const { requireAuth } = await import('../src/require-auth');
    const token = `${Buffer.from(JSON.stringify({ alg: 'EdDSA', typ })).toString('base64url')}.payload.signature`;
    const result = await requireAuth(sessionRequest({ cookie: `imajin_session=${token}` }), { sessionOnly: true });
    expect(result).toEqual({ error: 'User session required', status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('never falls back to a bearer when sessionOnly is requested', async () => {
    const { requireAuth } = await import('../src/require-auth');
    const result = await requireAuth(new Request('https://kernel.test/pay/api/topup', {
      headers: { Authorization: 'Bearer any-service-or-user-token' },
    }), { sessionOnly: true });
    expect(result).toEqual({ error: 'User session required', status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates the user session cookie even when a bearer is also present', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    const result = await requireAuth(sessionRequest({ Authorization: 'Bearer ignored' }), { sessionOnly: true });
    expect(result).toMatchObject({ identity: { id: AGENT } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an invalid session rather than falling back to a bearer', async () => {
    const { requireAuth } = await import('../src/require-auth');
    fetchMock.mockResolvedValue(jsonResponse({}, false, 401));
    const result = await requireAuth(sessionRequest({ Authorization: 'Bearer ignored' }), { sessionOnly: true });
    expect(result).toEqual({ error: 'Invalid or expired session', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

afterEach(() => {
  delete process.env.AUTH_SERVICE_URL;
  delete process.env.AUTH_INTERNAL_API_KEY;
  delete process.env.ATTESTATION_INTERNAL_API_KEY;
  setVaultInternalApiKey(undefined);
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The session-validation call every requireAuth() invocation makes first. */
function mockSessionOk(did = AGENT) {
  fetchMock.mockImplementationOnce((url: string) => {
    expect(url).toBe('https://auth.test/api/session');
    return Promise.resolve(jsonResponse({ did, scope: 'actor' }));
  });
}

describe('requireAuth — X-Acting-For grants-first resolution (#1887)', () => {
  it('authorizes via the dual-read endpoint when it reports an active grant, without ever calling the legacy controllers endpoint', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce((url: string, init: RequestInit) => {
      expect(url).toBe('https://auth.test/api/internal/verify-delegation');
      expect((init.headers as Record<string, string>)['x-internal-key']).toBe(INTERNAL_KEY);
      expect(JSON.parse(init.body as string)).toEqual({ agentDid: AGENT, principalDid: PRINCIPAL });
      return Promise.resolve(jsonResponse({ allowed: true, via: 'grant', grantId: 'grant_1' }));
    });

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect('identity' in result && result.identity.actingFor).toBe(PRINCIPAL);
    expect('identity' in result && result.identity.actingForRole).toBe('agent');
    expect(fetchMock).toHaveBeenCalledTimes(2); // session + verify-delegation only
  });

  it('authorizes via the dual-read endpoint reporting a membership fallback', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ allowed: true, via: 'membership' })));

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect('identity' in result && result.identity.actingFor).toBe(PRINCIPAL);
  });

  it('falls back to the legacy membership-only controllers check when AUTH_INTERNAL_API_KEY is unset', async () => {
    delete process.env.AUTH_INTERNAL_API_KEY;
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce((url: string, init: RequestInit) => {
      expect(url).toBe(`https://auth.test/api/groups/${encodeURIComponent(PRINCIPAL)}/controllers/${encodeURIComponent(AGENT)}`);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${ATTESTATION_KEY}`);
      return Promise.resolve(jsonResponse({ valid: true, role: 'agent', allowedServices: null }));
    });

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect('identity' in result && result.identity.actingFor).toBe(PRINCIPAL);
    expect('identity' in result && result.identity.actingForRole).toBe('agent');
  });

  it('fails closed (never reads process.env) when the vault key is missing, even if ATTESTATION_INTERNAL_API_KEY is hand-set (#2353 step 4)', async () => {
    delete process.env.AUTH_INTERNAL_API_KEY; // force the legacy controllers path
    setVaultInternalApiKey(undefined);
    process.env.ATTESTATION_INTERNAL_API_KEY = ATTESTATION_KEY;
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect(result).toEqual({ error: 'Not authorized to act for this identity', status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1); // session only — the controllers call was never attempted
  });

  it('falls back to the legacy membership check when the dual-read endpoint errors', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('ECONNREFUSED')));
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ valid: true, role: 'agent', allowedServices: null })));

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect('identity' in result && result.identity.actingFor).toBe(PRINCIPAL);
  });

  it('falls back to the legacy membership check when the dual-read endpoint responds with a non-2xx status', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({}, false, 500)));
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ valid: true, role: 'agent', allowedServices: null })));

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect('identity' in result && result.identity.actingFor).toBe(PRINCIPAL);
  });

  it.each([
    'rejects when the dual-read endpoint denies outright',
    'rejects when both the dual-read endpoint and the legacy fallback deny',
  ])('%s', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ allowed: false, via: 'none' })));

    const result = await requireAuth(sessionRequest({ 'x-acting-for': PRINCIPAL }));

    expect(result).toEqual({ error: 'Not authorized to act for this identity', status: 403 });
  });

  it('does not consult X-Acting-For resolution at all when the header is absent', async () => {
    const { requireAuth } = await import('../src/require-auth');
    mockSessionOk();

    const result = await requireAuth(sessionRequest());

    expect('identity' in result && result.identity.actingFor).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1); // session only
  });
});

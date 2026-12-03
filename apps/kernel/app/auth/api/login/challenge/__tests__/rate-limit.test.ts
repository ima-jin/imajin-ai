import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/src/db', () => ({ db: {}, identities: {}, challenges: {}, storedKeys: {}, mfaMethods: {} }));
vi.mock('@/src/lib/auth/crypto', () => ({ generateChallenge: vi.fn(), didFromPublicKey: vi.fn() }));
vi.mock('@/src/lib/auth/dfos', () => ({
  hasDfosChain: vi.fn(), getIdentityByDfosDid: vi.fn(), storeDfosChain: vi.fn(),
}));
vi.mock('@/src/lib/auth/chain-providers', () => ({ verifyChainLog: vi.fn() }));
vi.mock('@/src/lib/auth/jwt', () => ({ createSessionToken: vi.fn(), getSessionCookieOptions: vi.fn() }));
vi.mock('@/src/lib/auth/session-cookie', () => ({ withSessionCookie: vi.fn() }));
vi.mock('@imajin/logger', () => ({
  withLogger: (_service: string, handler: Function) => (request: NextRequest) =>
    handler(request, { log: { error: vi.fn() } }),
}));
vi.mock('@/app/auth/lib/preflight', () => ({ preflight: vi.fn() }));

let login: typeof import('../route')['POST'];
let methods: typeof import('../../../account/methods/route')['GET'];
let presentChain: typeof import('../../../identity/present-chain/route')['POST'];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
  vi.resetModules();
  ({ POST: login } = await import('../route'));
  ({ GET: methods } = await import('../../../account/methods/route'));
  ({ POST: presentChain } = await import('../../../identity/present-chain/route'));
});

afterEach(() => vi.useRealTimers());

function request(path: string, ip: string, actingAs?: string) {
  return new NextRequest(`http://localhost${path}`, {
    method: path.endsWith('/methods') ? 'GET' : 'POST',
    headers: {
      'x-forwarded-for': ip,
      ...(actingAs ? { 'x-acting-as': actingAs } : {}),
    },
    ...(path.endsWith('/methods') ? {} : { body: '{}' }),
  });
}

describe('login challenge rate limit', () => {
  it.each([undefined, 'did:imajin:test-org'])(
    'isolates account-method traffic and preserves 10/min for acting identity %s',
    async (actingAs) => {
      const ip = '192.0.2.1';
      const accountRequest = () => request('/auth/api/account/methods', ip, actingAs);
      const loginRequest = () => request('/auth/api/login/challenge', ip, actingAs);

      // Invalid requests exercise admission without any database reads or writes.
      for (let i = 0; i < 20; i++) {
        expect((await methods(accountRequest())).status).toBe(400);
      }
      expect((await methods(accountRequest())).status).toBe(429);
      for (let i = 0; i < 10; i++) {
        expect((await presentChain(request('/auth/api/identity/present-chain', ip, actingAs))).status).toBe(400);
      }
      expect((await presentChain(request('/auth/api/identity/present-chain', ip, actingAs))).status).toBe(429);
      for (let i = 0; i < 10; i++) {
        expect((await login(loginRequest())).status).toBe(400);
      }
      const blocked = await login(loginRequest());
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('Retry-After')).toBe('60');
      expect(await blocked.json()).toEqual({ error: 'Too many requests', retryAfter: 60 });

      // Another client still has its own quota on the same route.
      expect((await login(request('/auth/api/login/challenge', '192.0.2.2', actingAs))).status).toBe(400);
      vi.advanceTimersByTime(59_999);
      expect((await login(loginRequest())).status).toBe(429);
      vi.advanceTimersByTime(1);
      expect((await login(loginRequest())).status).toBe(400);
      expect((await methods(accountRequest())).status).toBe(400);
    },
  );

  it('does not grant another IP quota when x-acting-as changes', async () => {
    for (let i = 0; i < 10; i++) {
      await login(request('/auth/api/login/challenge', '192.0.2.3'));
    }
    expect((await login(request('/auth/api/login/challenge', '192.0.2.3', 'did:imajin:test-org'))).status).toBe(429);
  });
});

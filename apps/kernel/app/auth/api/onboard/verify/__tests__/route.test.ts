import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ limit: vi.fn(), grace: vi.fn(), rate: vi.fn() }));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }) },
  onboardTokens: {},
}));
vi.mock('@/src/lib/auth/onboard', () => ({
  handleExpiredOrUsedToken: mocks.grace,
  addScopeMembership: vi.fn(),
  resolveOnboardIdentity: vi.fn(),
  resolveOnboardRedirect: vi.fn(),
}));
vi.mock('@/src/lib/auth/jwt', () => ({
  getSessionCookieOptions: () => ({ name: 'session', options: {} }),
  verifySessionToken: vi.fn(),
  createSessionToken: vi.fn(),
}));
vi.mock('@/src/lib/auth/emit-session-attestation', () => ({ emitSessionAttestation: vi.fn() }));
vi.mock('@/src/lib/auth/consume-invite', () => ({ consumePendingInvites: vi.fn() }));
vi.mock('@/src/lib/auth/onboard-tickets', () => ({ migrateOnboardTickets: vi.fn() }));
vi.mock('@imajin/bus', () => ({ publish: vi.fn() }));
vi.mock('@imajin/config', () => ({ rateLimit: mocks.rate, getClientIP: () => '127.0.0.1' }));

import { GET } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'https://node.example.test');
  mocks.limit.mockResolvedValue([]);
  mocks.rate.mockReturnValue({ limited: false });
});
afterEach(() => vi.unstubAllEnvs());

describe('onboarding has no default app destination', () => {
  it('reports throttled verification without token lookup', async () => {
    mocks.rate.mockReturnValue({ limited: true });
    const response = await GET(new NextRequest('https://node.example.test/auth/api/onboard/verify?token=fixture'));
    expect(response.status).toBe(429);
    expect(await response.text()).toContain('ONBOARD_RATE_LIMITED');
    expect(mocks.limit).not.toHaveBeenCalled();
  });
  it.each([
    ['', 400, 'ONBOARD_TOKEN_MISSING'],
    ['?token=expired', 410, 'ONBOARD_TOKEN_EXPIRED'],
  ])('shows code and matching response correlation id for %s', async (query, status, code) => {
    mocks.grace.mockResolvedValue(null);
    const response = await GET(new NextRequest(`https://node.example.test/auth/api/onboard/verify${query}`));
    expect(response.status).toBe(status);
    const html = await response.text();
    expect(html).toContain(code);
    expect(html).toContain(response.headers.get('x-correlation-id'));
    expect(html).not.toContain('Something went wrong');
  });
  it('shows safe diagnostics on thrown verification failure, never raw details', async () => {
    mocks.limit.mockRejectedValue(new Error('private fixture'));
    const response = await GET(new NextRequest('https://node.example.test/auth/api/onboard/verify?token=fixture'));
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain('ONBOARD_VERIFY_FAILED');
    expect(html).toContain(response.headers.get('x-correlation-id'));
    expect(html).not.toContain('private fixture');
  });
  it('passes the node origin to the expired-token session recovery', async () => {
    mocks.grace.mockResolvedValue(Response.redirect('https://node.example.test'));
    const response = await GET(new NextRequest('https://node.example.test/auth/api/onboard/verify?token=used'));
    expect(mocks.grace).toHaveBeenCalledWith('used', null, expect.anything(), 'https://node.example.test');
    expect(response.headers.get('location')).toBe('https://node.example.test/');
  });
  it('uses the same kernel fallback for the already-used link', async () => {
    mocks.grace.mockResolvedValue(null);
    mocks.limit.mockResolvedValueOnce([]).mockResolvedValueOnce([{ usedAt: new Date(), redirectUrl: null }]);
    const response = await GET(new NextRequest('https://node.example.test/auth/api/onboard/verify?token=used'));
    const body = await response.text();
    expect(body).toContain('href="https://node.example.test"');
    expect(body).toContain('ONBOARD_TOKEN_USED');
    expect(body).toContain(response.headers.get('x-correlation-id'));
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(body).not.toContain('events.imajin.ai');
  });
});

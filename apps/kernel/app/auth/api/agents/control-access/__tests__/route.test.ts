import { beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), access: vi.fn() }));
vi.mock('@imajin/auth', () => ({ requireAppAuth: mocks.auth }));
vi.mock('@/src/lib/auth/control-access', () => ({ controlAccess: mocks.access }));
import { GET } from '../route';

const context = { appDid: 'did:imajin:box', userDid: 'did:imajin:owner' };
const request = (headers: Record<string, string> = {}) => new NextRequest('https://kernel.example/auth/api/agents/control-access', {
  headers: { Authorization: `Bearer ${randomBytes(32).toString('hex')}`, ...headers },
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ appAuth: context });
  mocks.access.mockResolvedValue('did:imajin:owner');
});
it('uses canonical app auth with a service-specific live act-as check', async () => {
  const req = request({ 'x-acting-as': 'did:imajin:org', 'x-imajin-did': 'did:imajin:forged' });
  const result = await GET(req);
  expect(mocks.auth).toHaveBeenCalledWith(req, { scope: 'identity:read', service: 'auth' });
  expect(mocks.access).toHaveBeenCalledWith(context);
  expect(await result.json()).toEqual({ did: 'did:imajin:owner' });
  expect(result.headers.get('cache-control')).toBe('no-store');
});
it('refuses static headers/cookies without a short-lived app bearer', async () => {
  const result = await GET(new NextRequest('https://kernel.example/auth/api/agents/control-access', {
    headers: { 'x-app-did': 'did:imajin:owner', 'x-imajin-did': 'did:imajin:owner' },
  }));
  expect(result.status).toBe(401);
  expect(mocks.auth).not.toHaveBeenCalled();
});
it.each([401, 403, 503])('preserves canonical auth refusal %s (including denied act-as and missing scope)', async status => {
  mocks.auth.mockResolvedValue({ error: 'refused', status });
  expect((await GET(request())).status).toBe(status);
  expect(mocks.access).not.toHaveBeenCalled();
});
it('refuses a DID without owner or live grant authority', async () => {
  mocks.access.mockResolvedValue(null);
  expect((await GET(request())).status).toBe(403);
});
it('fails closed during a database or authority outage', async () => {
  mocks.access.mockRejectedValue(new Error('offline'));
  expect((await GET(request())).status).toBe(503);
});

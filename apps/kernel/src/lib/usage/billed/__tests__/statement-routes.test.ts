import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  sealApiKey: vi.fn(),
  keySealed: vi.fn(),
  revokeApiKey: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: mocks.requireAuth,
  requireAppAuth: async () => ({ error: 'Unauthorized', status: 401 }),
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/db', () => ({ db: {}, registryApps: {} }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }) }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: () => new Response(null, { status: 204 }) }));
vi.mock('../statement-connectors', () => ({
  warpBilling: mocks,
  kimiBilling: mocks,
}));

import * as warpRoute from '@/app/warp/api/billing-key/route';
import * as kimiRoute from '@/app/moonshot/api/billing-key/route';

function request(body: unknown = { token: 'fixture-not-a-provider-key', ownerDid: 'did:imajin:forged' }) {
  return new NextRequest('https://kernel.test/billing-key', { method: 'POST', body: JSON.stringify(body) });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAuth.mockResolvedValue({ identity: { id: 'did:imajin:human' } });
  mocks.keySealed.mockResolvedValue(true);
  mocks.revokeApiKey.mockResolvedValue(true);
});

describe.each([['warp', warpRoute], ['kimi', kimiRoute]] as const)('%s billing routes', (_provider, route) => {
  it.each([undefined, 'did:imajin:org'])('seals and reads only the authenticated acting principal %s', async actingAs => {
    mocks.requireAuth.mockResolvedValue({ identity: { id: 'did:imajin:human', actingAs } });
    const owner = actingAs ?? 'did:imajin:human';
    const response = await route.POST(request());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ sealed: true });
    expect(mocks.sealApiKey).toHaveBeenCalledWith(owner, 'fixture-not-a-provider-key', undefined, undefined);
    expect(await (await route.GET(request())).json()).toEqual({ keySealed: true });
    expect(mocks.keySealed).toHaveBeenCalledWith(owner);
    expect(await (await route.DELETE(request())).json()).toEqual({ revoked: true });
    expect(mocks.revokeApiKey).toHaveBeenCalledWith(owner);
  });

  it.each([401, 403])('denies unauthenticated or unauthorized requests (%s) before touching credentials', async status => {
    mocks.requireAuth.mockResolvedValue({ error: 'Denied', status });
    for (const handler of [route.GET, route.POST, route.DELETE]) {
      expect((await handler(request())).status).toBe(status);
    }
    expect(mocks.sealApiKey).not.toHaveBeenCalled();
    expect(mocks.keySealed).not.toHaveBeenCalled();
    expect(mocks.revokeApiKey).not.toHaveBeenCalled();
  });

  it.each([{}, { token: '' }, { token: 1 }])('rejects invalid credential bodies %j', async body => {
    expect((await route.POST(request(body))).status).toBe(400);
    expect(mocks.sealApiKey).not.toHaveBeenCalled();
  });
});

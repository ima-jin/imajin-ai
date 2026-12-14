import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  auth: vi.fn(), resolveOwner: vi.fn(), list: vi.fn(), notify: vi.fn(),
  values: new Map<string, string>(), seal: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.auth, resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/vault', () => ({
  loadAndUnseal: async (field: string) => h.values.get(field),
  sealAndStore: async (field: string, value: string) => { h.seal(field, value); h.values.set(field, value); },
}));
vi.mock('@/src/lib/kernel/connector-owner-did', () => ({ resolveConnectorOwnerDid: h.resolveOwner }));
vi.mock('@/src/lib/notify/connector-events', () => ({ notifyConnectorModelsChanged: h.notify }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: () => new Response(null, { status: 204 }) }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }));

import { createConnectorModelPickerRoute } from '../connector-model-picker-route';
import { loadOfferedModelIds } from '../connector-offered-models';
import { canEditConnectorModels } from '../connector-model-owner';

const OWNER = 'did:imajin:owner';
const ORG = 'did:imajin:org';
const routes = createConnectorModelPickerRoute({
  id: 'anthropic', displayName: 'Anthropic',
  loadSealedCredentials: async did => ({
    apiKey: '', modelId: 'picked', offeredModelIds: await loadOfferedModelIds('anthropic', did),
  }),
  keyPending: async () => false, setModelId: vi.fn(), listModels: h.list, probeModel: async () => ({ ok: true }),
});
const req = (body?: unknown, headers?: Record<string, string>) => new NextRequest('https://kernel.test/anthropic/api/models', {
  ...(body === undefined ? {} : { method: 'PUT', body: JSON.stringify(body) }), headers,
});
beforeEach(() => {
  vi.clearAllMocks();
  h.values.clear();
  h.auth.mockResolvedValue({ identity: { id: OWNER, subtype: 'human' } });
  h.resolveOwner.mockResolvedValue({ ok: true, ownerDid: OWNER });
  h.list.mockResolvedValue({ ok: true, models: [
    { id: 'claude-haiku-5-5', name: 'Haiku' },
    { id: 'claude-haiku-4-5-20251001', name: 'Snapshot' },
  ] });
});

describe('sealed offered-model write route', () => {
  it.each([false, true])('persists defaults, unchecks and rechecks in personal/acting-org context=%s', async org => {
    const did = org ? ORG : OWNER;
    if (org) {
      h.auth.mockResolvedValue({ identity: { id: OWNER, actingAs: ORG, actingAsRole: 'owner', subtype: 'human' } });
      h.resolveOwner.mockResolvedValue({ ok: true, ownerDid: ORG });
    }
    expect(await (await routes.GET(req())).json()).toMatchObject({
      offeredModelIds: ['claude-haiku-5-5'], canEditOfferedModels: true,
    });
    expect(h.seal).toHaveBeenCalledWith(`anthropic-offered-model-ids:${did}`, '["claude-haiku-5-5"]');
    for (const ids of [[], ['claude-haiku-4-5-20251001']]) {
      expect((await routes.PUT(req({ offeredModelIds: ids }))).status).toBe(200);
      expect(await (await routes.GET(req())).json()).toMatchObject({ offeredModelIds: ids });
    }
    expect(h.values.has(`anthropic-offered-model-ids:${org ? OWNER : ORG}`)).toBe(false);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });
  it('does not overwrite the saved list when the upstream catalog changes', async () => {
    h.values.set(`anthropic-offered-model-ids:${OWNER}`, '[]');
    expect(await (await routes.GET(req())).json()).toMatchObject({ offeredModelIds: [] });
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each([
    null, {}, [''], [123], ['a', 'a'], [' padded '], ['x'.repeat(257)],
    Array.from({ length: 2001 }, (_, i) => `id-${i}`), ['unknown-model'],
  ])('rejects invalid offers %# without storage', async offeredModelIds => {
    expect((await routes.PUT(req({ offeredModelIds }))).status).toBe(400);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each([
    { id: 'did:imajin:other', subtype: 'human' },
    { id: OWNER, subtype: 'agent' },
    { id: OWNER, subtype: 'presence' },
    { id: OWNER, subtype: 'human', actingFor: OWNER },
    { id: OWNER, subtype: 'human', actingAs: ORG, actingAsRole: 'member' },
  ])('returns 403 and no checkbox authority for a non-owner %#', async identity => {
    h.auth.mockResolvedValue({ identity });
    const response = await routes.PUT(req({ offeredModelIds: [] }));
    expect(response.status).toBe(403);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.seal).not.toHaveBeenCalled();
    expect(await (await routes.GET(req())).json()).not.toHaveProperty('canEditOfferedModels');
  });
  it.each(['authorization', 'x-app-did', 'x-app-authorization', 'x-acting-for'])('rejects delegated %s credentials', async header => {
    expect((await routes.PUT(req({ offeredModelIds: [] }, { [header]: 'delegated' }))).status).toBe(403);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it('refuses unauthenticated writes and reads no offered-list authority', async () => {
    h.auth.mockResolvedValue({ error: 'No session', status: 401 });
    expect(await canEditConnectorModels(req(), OWNER)).toBe(false);
    expect((await routes.PUT(req({ offeredModelIds: [] }))).status).toBe(403);
  });
  it('preserves the authentication rejection before parsing or listing', async () => {
    h.resolveOwner.mockResolvedValue({ ok: false, status: 401, error: 'No session' });
    expect((await routes.PUT(req({ offeredModelIds: [] }))).status).toBe(401);
    expect(h.list).not.toHaveBeenCalled();
  });
  it('sanitizes corrupt sealed data rather than widening access or leaking it', async () => {
    h.values.set(`anthropic-offered-model-ids:${OWNER}`, 'private-invalid-json');
    await expect(loadOfferedModelIds('anthropic', OWNER)).rejects.toThrow('Offered model configuration unavailable');
  });
  it('reports provider failure without changing existing offers', async () => {
    h.list.mockResolvedValue({ ok: false, status: 500, statusText: 'unavailable' });
    expect((await routes.PUT(req({ offeredModelIds: [] }))).status).toBe(502);
    expect(h.seal).not.toHaveBeenCalled();
  });
});

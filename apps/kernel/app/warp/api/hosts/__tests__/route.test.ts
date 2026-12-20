import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ auth: vi.fn(), admin: vi.fn(), load: vi.fn(), seal: vi.fn() }));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.auth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/db', () => ({ db: { transaction: (fn: (tx: object) => unknown) => fn({}) } }));
vi.mock('@/src/lib/kernel/org-held-connection-policy', () => ({ authorizeOrgConnectionAdmin: h.admin }));
vi.mock('@/src/lib/kernel/external-mcp', () => ({}));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: h.load, sealAndStore: h.seal }));
import { GET, PUT, OPTIONS } from '../route';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';
const PERSON = 'did:imajin:person';
const ORG = 'did:imajin:org';
const identity = { id: PERSON, scope: 'actor', subtype: 'human' };
function req(body?: unknown, headers: Record<string, string> = {}, raw?: string) {
  return new NextRequest('https://kernel.test/warp/api/hosts', {
    method: body === undefined && raw === undefined ? 'GET' : 'PUT', headers,
    ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ identity });
  h.admin.mockResolvedValue(undefined);
});

describe('owner-managed worker registration', () => {
  it.each([false, true])('uses the personal or acting org DID (org=%s)', async org => {
    h.auth.mockResolvedValue({ identity: { ...identity, ...(org ? { actingAs: ORG, actingAsRole: 'admin' } : {}) } });
    const headers = org ? { 'x-acting-as': ORG } : {};
    const response = await PUT(req({ hosts: ['imajin-ml'], ownerDid: 'did:foreign' }, headers));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hosts: ['imajin-ml'] });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(h.seal).toHaveBeenCalledWith(`warp-worker-hosts:${org ? ORG : PERSON}`, '["imajin-ml"]');
    if (org) expect(h.admin).toHaveBeenCalledWith({}, { actorDid: PERSON, orgDid: ORG });
    expect(h.auth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
  });
  it('returns registered hosts and retains revocations as signed replacements', async () => {
    h.load.mockResolvedValue('["imajin-ml"]');
    expect(await (await GET(req())).json()).toEqual({ hosts: ['imajin-ml'] });
    expect(h.load).toHaveBeenCalledWith(`warp-worker-hosts:${PERSON}`);
    expect(await (await PUT(req({ hosts: [] }))).json()).toEqual({ hosts: [] });
    expect(h.seal).toHaveBeenCalledWith(`warp-worker-hosts:${PERSON}`, '[]');
  });
  it('reads an unconfigured owner as an empty list', async () => {
    expect(await (await GET(req())).json()).toEqual({ hosts: [] });
  });
  it.each([GET, PUT])('rejects unauthenticated access', async handler => {
    h.auth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
    expect((await handler(req({ hosts: [] }))).status).toBe(401);
    expect(h.load).not.toHaveBeenCalled();
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each([
    { subtype: 'agent' }, { scope: 'org' }, { actingFor: 'did:foreign' },
    { actingAs: ORG, actingAsRole: 'member' },
  ])('refuses runtime or non-admin identities %j', async changes => {
    h.auth.mockResolvedValue({ identity: { ...identity, ...changes } });
    expect((await PUT(req({ hosts: ['worker'] }))).status).toBe(403);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each(['authorization', 'x-app-did', 'x-app-authorization', 'x-acting-for'])('refuses management through %s', async header => {
    expect((await PUT(req({ hosts: ['worker'] }, { [header]: 'not-authority' }))).status).toBe(403);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each([false, true])('fails closed on revoked org admin or unavailable membership (unavailable=%s)', async unavailable => {
    h.auth.mockResolvedValue({ identity: { ...identity, actingAs: ORG, actingAsRole: 'owner' } });
    h.admin.mockRejectedValue(unavailable ? new Error('private') : new ExternalMcpError(403, 'Denied'));
    expect((await PUT(req({ hosts: ['worker'] }))).status).toBe(unavailable ? 503 : 403);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it.each([null, [], {}, { hosts: 'worker' }, { hosts: ['a', 'a'] }, { hosts: ['warp-hosted'] }])(
    'rejects invalid registration body %j', async body => {
      expect((await PUT(req(body))).status).toBe(400);
      expect(h.seal).not.toHaveBeenCalled();
    });
  it('bounds request bytes and rejects malformed JSON', async () => {
    expect((await PUT(req(undefined, {}, 'x'.repeat(16_385)))).status).toBe(413);
    expect((await PUT(req(undefined, {}, '{'))).status).toBe(400);
    expect((await PUT(req())).status).toBe(400);
    expect(h.seal).not.toHaveBeenCalled();
  });
  it('redacts write and read diagnostics', async () => {
    h.seal.mockRejectedValueOnce(new Error('private diagnostics'));
    const write = await PUT(req({ hosts: ['worker'] }));
    expect(write.status).toBe(500);
    expect(await write.text()).not.toContain('private');
    h.load.mockRejectedValueOnce(new Error('private diagnostics'));
    expect((await GET(req())).status).toBe(503);
  });
  it('supports preflight', async () => {
    expect((await OPTIONS(req())).status).toBe(204);
  });
});

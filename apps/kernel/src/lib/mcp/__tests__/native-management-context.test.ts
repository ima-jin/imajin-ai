import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Identity } from '@imajin/auth';

const h = vi.hoisted(() => ({
  auth: vi.fn(), find: vi.fn(), read: vi.fn(), publish: vi.fn(), widen: vi.fn(),
  update: vi.fn(), revoke: vi.fn(), bus: vi.fn(),
  authorityRows: [] as Record<string, unknown>[][],
  authorityRead: vi.fn(),
  authoritySelect: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.auth,
  resolveActingDid: (identity: Identity) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/kernel/connector-owner-did', () => ({
  resolveConnectorOwnerDid: vi.fn(() => { throw new Error('Generic owner resolution must not run'); }),
}));
vi.mock('@/src/lib/kernel/grant-connection-pins', () => ({
  resolveGrantConnectionPin: vi.fn(async () => undefined),
  ConnectionPinError: class extends Error {},
}));
vi.mock('@/src/lib/mcp/scope-manifest', () => ({
  findMcpManifestAsset: h.find, readActiveMcpScopes: h.read,
  publishMcpScopeManifest: h.publish, widenMcpClientScopes: h.widen,
  VALID_MCP_SCOPES: ['media:read', 'discovery:read'],
}));
vi.mock('@/src/db', () => ({
  db: {
    update: () => ({ set: () => ({ where: h.update }) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      select: h.authoritySelect,
    }),
  },
  channelLinks: { channel: 'channel', did: 'did', appDid: 'appDid', status: 'status' },
  identities: { id: 'id' },
  identityMembers: { identityDid: 'identityDid', memberDid: 'memberDid', removedAt: 'removedAt' },
}));
vi.mock('@/src/lib/vault', () => ({ revokeVaultDelegationGrantsForConnector: h.revoke }));
vi.mock('@imajin/bus', () => ({ publish: h.bus }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: () => new Response(null, { status: 204 }) }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));

import { GET, POST } from '@/app/mcp/api/scope-manifest/route';
import { POST as disconnect } from '@/app/mcp/api/disconnect/route';

const HUMAN = 'did:imajin:human';
const ORG = 'did:imajin:artifact';
const human: Identity = { id: HUMAN, scope: 'actor', subtype: 'human' };
function request(path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new NextRequest(`https://kernel.test/mcp/api/${path}`, {
    method, headers, ...(method === 'POST' ? { body: JSON.stringify({ scopes: ['media:read'] }) } : {}),
  });
}
const operations = [
  ['status', GET, 'scope-manifest', 'GET'],
  ['scope update', POST, 'scope-manifest', 'POST'],
  ['revoke-all', disconnect, 'disconnect', 'POST'],
] as const;
beforeEach(() => {
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ identity: human });
  h.find.mockResolvedValue({ id: 'manifest' });
  h.read.mockResolvedValue([]);
  h.publish.mockResolvedValue('manifest');
  h.widen.mockResolvedValue(undefined);
  h.update.mockResolvedValue([]);
  h.revoke.mockResolvedValue(0);
  h.bus.mockResolvedValue(undefined);
  h.authorityRows = [
    [{ id: ORG, scope: 'business', suspendedAt: null }],
    [{ ...human, suspendedAt: null }],
    [{ role: 'owner', allowedServices: null }],
  ];
  h.authorityRead.mockImplementation(async () => h.authorityRows.shift() ?? []);
  h.authoritySelect.mockReturnValue({ from: () => ({ where: () => ({ for: h.authorityRead }) }) });
});

describe.each(operations)('MCP %s management', (_name, handler, path, method) => {
  it.each([null, 'owner', 'admin'])('uses only the verified %s context for every operation', async role => {
    const owner = role ? ORG : HUMAN;
    h.auth.mockResolvedValue({ identity: role ? { ...human, actingAs: ORG, actingAsRole: role } : human });
    if (role) h.authorityRows[2] = [{ role, allowedServices: ['connections'] }];
    const res = await handler(request(path, method, role ? { 'X-Acting-As': ORG } : {}));
    expect(res.status).toBe(200);
    expect(h.auth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
    for (const fn of [h.find, h.read, h.publish, h.widen]) {
      for (const [did] of fn.mock.calls) expect(did).toBe(owner);
    }
    if (path === 'disconnect') {
      expect(h.publish).toHaveBeenCalledWith(owner, []);
      expect(h.revoke).toHaveBeenCalledWith('mcp', owner);
      expect(h.bus).toHaveBeenCalledWith('connector.disconnected', expect.objectContaining({ subject: owner }));
    } else if (method === 'POST') {
      expect(h.publish).toHaveBeenCalledWith(owner, ['media:read']);
      expect(h.widen).toHaveBeenCalledWith(owner, ['media:read']);
    } else expect(h.find).toHaveBeenCalledWith(owner);
  });

  it.each(['member', 'maintainer', 'agent', '', undefined])('refuses the %s org role without reading or writing either grant', async role => {
    h.auth.mockResolvedValue({ identity: { ...human, actingAs: ORG, actingAsRole: role } });
    expect((await handler(request(path, method, { 'X-Acting-As': ORG }))).status).toBe(403);
    expectUntouched();
  });

  it.each(['business', 'community', 'family'])('allows a live admin of a %s with connections access', async scope => {
    h.auth.mockResolvedValue({ identity: { ...human, actingAs: ORG, actingAsRole: 'admin' } });
    h.authorityRows[0] = [{ id: ORG, scope, suspendedAt: null }];
    h.authorityRows[2] = [{ role: 'admin', allowedServices: ['connections'] }];
    expect((await handler(request(path, method, { 'X-Acting-As': ORG }))).status).toBe(200);
  });

  it.each([
    { subtype: 'agent' }, { subtype: 'presence' }, { subtype: undefined },
    { scope: 'business' }, { actingFor: ORG },
  ])('refuses non-direct human context %j', async fields => {
    h.auth.mockResolvedValue({ identity: { ...human, actingAs: ORG, actingAsRole: 'owner', ...fields } });
    expect((await handler(request(path, method))).status).toBe(403);
    expectUntouched();
  });

  it.each(['authorization', 'x-app-did', 'x-app-authorization', 'x-acting-for'])('refuses %s credential confusion', async header => {
    expect((await handler(request(path, method, { [header]: 'non-secret-fixture' }))).status).toBe(403);
    expectUntouched();
  });

  it.each([401, 403, 503])('propagates auth/context refusal %s without a personal fallback', async status => {
    h.auth.mockResolvedValue({ error: 'Context unavailable', status });
    expect((await handler(request(path, method, { 'X-Acting-As': ORG }))).status).toBe(status);
    expectUntouched();
  });

  it.each([
    ['non-org target', 0, { scope: 'actor', subtype: 'agent' }],
    ['suspended org', 0, { scope: 'business', suspendedAt: new Date() }],
    ['unavailable org', 0, null],
    ['unavailable human', 1, null],
    ['suspended human', 1, { ...human, suspendedAt: new Date() }],
    ['agent controller', 1, { ...human, subtype: 'agent' }],
    ['removed membership', 2, null],
    ['downgraded member', 2, { role: 'member', allowedServices: null }],
    ['no services', 2, { role: 'owner', allowedServices: [] }],
    ['other service only', 2, { role: 'admin', allowedServices: ['github'] }],
  ] as const)('rechecks live authority and refuses %s even after act-as succeeded', async (_label, index, row) => {
    h.auth.mockResolvedValue({ identity: { ...human, actingAs: ORG, actingAsRole: 'owner' } });
    h.authorityRows[index] = row ? [row] : [];
    expect((await handler(request(path, method, { 'X-Acting-As': ORG }))).status).toBe(403);
    expectUntouched();
  });

  it('fails closed when live org context cannot be read', async () => {
    h.auth.mockResolvedValue({ identity: { ...human, actingAs: ORG, actingAsRole: 'owner' } });
    h.authorityRead.mockRejectedValue(new Error('Database unavailable'));
    const result = await handler(request(path, method, { 'X-Acting-As': ORG }));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'Organization management context unavailable' });
    expectUntouched();
  });
});

function expectUntouched() {
  for (const fn of [h.find, h.read, h.publish, h.widen, h.update, h.revoke, h.bus]) expect(fn).not.toHaveBeenCalled();
}

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE, GET, POST } from '../route';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), controllers: vi.fn(), read: vi.fn(), mutate: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: mocks.auth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/auth/agent-controllers', () => ({ controllersOf: mocks.controllers }));
vi.mock('@/src/lib/inference/agent-keys', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/inference/agent-keys')>(),
  readAgentKeys: mocks.read, mutateAgentKey: mocks.mutate,
}));
vi.mock('@/src/db', () => ({ db: {}, identities: {}, attestations: {}, usageIncurred: {} }));
vi.mock('@/src/lib/vault', () => ({}));
vi.mock('@/src/lib/vault/field-status', () => ({}));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({}));
vi.mock('@/src/lib/kernel/member-connection-gate', () => ({}));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({}));

const agent = 'did:imajin:agent';
const person = 'did:imajin:person';
const org = 'did:imajin:org';
const params = { params: Promise.resolve({ did: agent }) };
const projection = { agentDid: agent, own: [], org: { did: org, keys: [] }, turns: [] };
function request(method: string, body?: unknown) {
  return new NextRequest(`http://localhost/jin/api/agents/${encodeURIComponent(agent)}/keys`, {
    method, ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ identity: { id: person, scope: 'actor', subtype: 'human' } });
  mocks.controllers.mockResolvedValue({ ownerDid: org, controllers: new Map([[person, 'org_admin']]) });
  mocks.read.mockResolvedValue(projection);
});

describe('agent keys controller boundary', () => {
  it.each(['GET', 'POST', 'DELETE'])('requires authentication for %s', async method => {
    mocks.auth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
    const response = await ({ GET, POST, DELETE }[method]!)(request(method), params);
    expect(response.status).toBe(401);
    expect(mocks.controllers).not.toHaveBeenCalled();
  });
  it.each([undefined, org])('forbids non-controller even with org context: %s', async actingAs => {
    mocks.auth.mockResolvedValue({ identity: { id: 'did:imajin:outsider', actingAs } });
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      expect((await ({ GET, POST, DELETE }[method])(request(method, { provider: 'anthropic', token: 'example' }), params)).status).toBe(403);
    }
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it.each([
    { id: org, actingAs: org }, { id: person, actingAs: 'did:imajin:other-org' },
    { id: person, actingFor: person },
  ])('refuses borrowed or unrelated authority: %j', async identity => {
    mocks.auth.mockResolvedValue({ identity });
    expect((await POST(request('POST', { provider: 'anthropic', token: 'example' }), params)).status).toBe(403);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it.each([undefined, org])('controller may read, seal and remove in context %s', async actingAs => {
    mocks.auth.mockResolvedValue({ identity: { id: person, actingAs } });
    const read = await GET(request('GET'), params);
    expect(await read.json()).toEqual({ principalDid: actingAs ?? person, ...projection });
    expect(read.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.auth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'auth' });
    expect((await POST(request('POST', { provider: 'anthropic', token: 'example' }), params)).status).toBe(201);
    expect(mocks.mutate).toHaveBeenLastCalledWith(agent, person, 'anthropic', { provider: 'anthropic', token: 'example' });
    expect((await DELETE(request('DELETE', { provider: 'anthropic' }), params)).status).toBe(200);
    expect(mocks.mutate).toHaveBeenLastCalledWith(agent, person, 'anthropic', undefined);
    expect(mocks.read).toHaveBeenLastCalledWith(agent, org);
  });
  it('returns 404 for inactive/unknown agent', async () => {
    mocks.controllers.mockResolvedValue(null);
    expect((await GET(request('GET'), params)).status).toBe(404);
  });
  it('allows the stored personal owner without selecting an org implicitly', async () => {
    mocks.controllers.mockResolvedValue({ ownerDid: person, controllers: new Map([[person, 'owner']]) });
    expect((await POST(request('POST', { provider: 'anthropic', token: 'example' }), params)).status).toBe(201);
    expect(mocks.read).toHaveBeenLastCalledWith(agent, person);
    expect(mocks.mutate).toHaveBeenLastCalledWith(agent, person, 'anthropic', expect.anything());
  });
  it.each([{}, [], null, { provider: 'invalid' }, { provider: 'anthropic', token: 'example' }])('validates removal input case %#', async body => {
    expect((await DELETE(request('DELETE', body), params)).status).toBe(400);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it('refuses invalid seal JSON and does not echo parser input', async () => {
    const response = await POST(new NextRequest('http://localhost/keys', { method: 'POST', body: '{' }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid agent key input' });
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it.each(['controllers', 'read', 'mutate'] as const)('redacts %s failure', async boundary => {
    mocks[boundary].mockRejectedValue(new Error('private-exception'));
    const response = await POST(request('POST', { provider: 'anthropic', token: 'example' }), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Agent keys unavailable' });
  });
});

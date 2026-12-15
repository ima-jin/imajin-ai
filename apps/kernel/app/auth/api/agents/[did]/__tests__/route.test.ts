import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const fixture = vi.hoisted(() => ({
  auth: vi.fn(), status: vi.fn(), revoke: vi.fn(), hardDelete: vi.fn(),
}));
vi.mock('@/src/db', () => ({ db: {} }));
vi.mock('@/src/lib/auth/grants', () => ({ revokeGrant: vi.fn() }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: vi.fn() }));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(),
  requireAuth: fixture.auth,
}));
vi.mock('@/src/lib/auth/agent-lifecycle', async original => ({
  ...await original<typeof import('@/src/lib/auth/agent-lifecycle')>(),
  agentDeletionStatus: fixture.status, revokeAgent: fixture.revoke, hardDeleteAgent: fixture.hardDelete,
}));
import { GET, DELETE } from '../route';
import { AgentLifecycleError } from '@/src/lib/auth/agent-lifecycle';

const HUMAN = 'did:imajin:human';
const ORG = 'did:imajin:org';
const AGENT = 'did:imajin:agent';
const params = (did = AGENT) => ({ params: Promise.resolve({ did }) });
const request = (suffix = '') => new NextRequest(`https://kernel.test/auth/api/agents/${AGENT}${suffix}`);

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.mockResolvedValue({ identity: { id: HUMAN, subtype: 'human' } });
  fixture.status.mockResolvedValue({ hardDeleteAllowed: true });
  fixture.revoke.mockResolvedValue({ revoked: true });
  fixture.hardDelete.mockResolvedValue({ deleted: true });
});

describe('agent lifecycle HTTP contract', () => {
  it('exposes employeeDid in the authenticated agent detail read', async () => {
    fixture.auth.mockResolvedValue({ identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'admin' } });
    fixture.status.mockResolvedValue({ did: AGENT, employeeDid: HUMAN, hardDeleteAllowed: false });
    const response = await GET(request(), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ did: AGENT, employeeDid: HUMAN });
  });
  it.each([GET, DELETE])('requires authentication', async handler => {
    fixture.auth.mockResolvedValue({ error: 'Not authenticated', status: 401 });
    expect((await handler(request(), params())).status).toBe(401);
    expect(fixture.status).not.toHaveBeenCalled();
    expect(fixture.revoke).not.toHaveBeenCalled();
  });
  it.each([
    { subtype: 'agent' },
    { actingFor: ORG },
    { actingAs: ORG, actingAsRole: 'member' },
    { actingAs: ORG, actingAsRole: 'agent' },
  ])('refuses delegated/non-admin management: %j', async identity => {
    fixture.auth.mockResolvedValue({ identity: { id: HUMAN, ...identity } });
    expect((await DELETE(request('?mode=hard'), params())).status).toBe(403);
    expect(fixture.hardDelete).not.toHaveBeenCalled();
  });
  it.each([401, 403])('propagates denied acting context (%s), never personal fallback', async status => {
    fixture.auth.mockResolvedValue({ error: 'Acting context denied', status });
    expect((await DELETE(request(), params())).status).toBe(status);
    expect(fixture.revoke).not.toHaveBeenCalled();
  });
  it('rejects malformed DIDs and unknown modes', async () => {
    expect((await DELETE(request(), params('bad'))).status).toBe(400);
    expect((await DELETE(request('?mode=anything'), params())).status).toBe(400);
    expect(fixture.revoke).not.toHaveBeenCalled();
  });
  it.each([undefined, ORG])('uses the effective owner and retains human audit actor (%s)', async actingAs => {
    fixture.auth.mockResolvedValue({ identity: { id: HUMAN, actingAs, actingAsRole: 'owner' } });
    expect((await DELETE(request(), params())).status).toBe(200);
    expect(fixture.revoke).toHaveBeenCalledWith(AGENT, actingAs ?? HUMAN, HUMAN);
    expect((await DELETE(request('?mode=hard'), params())).status).toBe(200);
    expect(fixture.hardDelete).toHaveBeenCalledWith(AGENT, actingAs ?? HUMAN, HUMAN);
    const response = await GET(request(), params());
    expect(fixture.status).toHaveBeenCalledWith(AGENT, actingAs ?? HUMAN);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it.each([403, 404, 409, 503])('returns lifecycle refusal status %s', async status => {
    fixture.hardDelete.mockRejectedValue(new AgentLifecycleError('Refused', status));
    const response = await DELETE(request('?mode=hard'), params());
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: 'Refused' });
  });
  it('does not expose internal failures', async () => {
    fixture.revoke.mockRejectedValue(new Error('database details'));
    const response = await DELETE(request(), params());
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('database details');
  });
});

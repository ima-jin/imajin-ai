import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AgentLifecycleError } from '@/src/lib/auth/agent-lifecycle-error';

const h = vi.hoisted(() => ({
  auth: vi.fn(), list: vi.fn(), decide: vi.fn(), parse: vi.fn(), prepare: vi.fn(), human: true,
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: h.auth,
}));
vi.mock('@/src/db', async () => {
  const query = { limit: async () => h.human ? [{ id: 'human' }] : [] };
  return {
    ...await import('@/src/db/schemas/auth'),
    db: { select: () => ({ from: () => ({ where: () => query }) }) },
  };
});
vi.mock('@/src/lib/auth/agent-employee-binding', () => ({
  listEmployeeAgents: h.list, decideEmployeeBinding: h.decide, parseBindingDecision: h.parse,
}));
vi.mock('@/src/lib/auth/agent-provisioner', () => ({ prepareAcceptedProvision: h.prepare }));
import { GET } from '../route';
import { POST } from '@/app/auth/api/agents/provision/[id]/binding/route';

function request(body?: unknown) {
  return new NextRequest('https://kernel.test/auth/api/agents/mine', body === undefined ? {} : {
    method: 'POST', body: JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ id: 'provision' }) };
beforeEach(() => {
  vi.clearAllMocks(); h.human = true;
  h.auth.mockResolvedValue({ identity: { id: 'did:imajin:human', actingAs: 'did:imajin:org' } });
  h.list.mockResolvedValue([]);
  h.parse.mockImplementation(value => value);
  h.decide.mockResolvedValue({ ok: true, attestationId: 'signed' });
  h.prepare.mockResolvedValue({ prepared: true });
});

describe('employee binding routes', () => {
  it('scopes listing to the session human even in acting-org context', async () => {
    const response = await GET(request());
    expect(await response.json()).toEqual({ employeeDid: 'did:imajin:human', agents: [] });
    expect(h.list).toHaveBeenCalledWith('did:imajin:human');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it.each([401, 403])('preserves authentication refusal %s on both routes', async status => {
    h.auth.mockResolvedValue({ error: 'Denied', status });
    expect((await GET(request())).status).toBe(status);
    expect((await POST(request({ action: 'accept', version: 1 }), params)).status).toBe(status);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.decide).not.toHaveBeenCalled();
  });
  it.each(['nonhuman', 'delegated'])('refuses %s authentication before listing or mutation', async kind => {
    if (kind === 'nonhuman') h.human = false;
    else h.auth.mockResolvedValue({ identity: { id: 'did:imajin:human', actingFor: 'did:imajin:org' } });
    expect((await GET(request())).status).toBe(403);
    expect((await POST(request({}), params)).status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
  });
  it('sanitizes list storage errors', async () => {
    h.list.mockRejectedValue(new Error('internal failure'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Unable to list employee agents' });
  });
  it('rejects malformed JSON before executing a decision', async () => {
    const response = await POST(new NextRequest('https://kernel.test', { method: 'POST', body: '{' }), params);
    expect(response.status).toBe(400);
    expect(h.decide).not.toHaveBeenCalled();
  });
  it.each(['accept', 'decline', 'revoke', 'rebind'])('returns signed %s success without confusing actor and org', async action => {
    const input = { action, version: 2 };
    const response = await POST(request(input), params);
    expect(response.status).toBe(200);
    expect(h.decide).toHaveBeenCalledWith('provision', {
      id: 'did:imajin:human', effectiveDid: 'did:imajin:org',
    }, input);
    expect(h.prepare).toHaveBeenCalledTimes(action === 'accept' ? 1 : 0);
    expect(await response.json()).toMatchObject({ ok: true, attestationId: 'signed' });
  });
  it('returns validation refusal without attempting the change', async () => {
    h.parse.mockImplementation(() => { throw new AgentLifecycleError('Invalid decision', 400); });
    const response = await POST(request({}), params);
    expect(response.status).toBe(400);
    expect(h.decide).not.toHaveBeenCalled();
  });
  it.each([403, 409])('returns lifecycle refusal %s without preparing runtime', async status => {
    h.decide.mockRejectedValue(new AgentLifecycleError('Refused', status));
    expect((await POST(request({ action: 'accept', version: 1 }), params)).status).toBe(status);
    expect(h.prepare).not.toHaveBeenCalled();
  });
  it('sanitizes an unexpected transaction failure', async () => {
    h.decide.mockRejectedValue(new Error('internal details'));
    const response = await POST(request({ action: 'accept', version: 1 }), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Unable to change employee binding' });
  });
});

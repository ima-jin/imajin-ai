/**
 * Tests for POST/GET /auth/api/agents/provision (#1933) — owner-direct-only
 * issuance, mirroring the `POST /auth/api/grants` auth rules (#1882).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { requireAuthMock, createProvisionMock, listProvisionsMock } = vi.hoisted(() => ({
  requireAuthMock: vi.fn(),
  createProvisionMock: vi.fn(),
  listProvisionsMock: vi.fn(),
}));

vi.mock('@imajin/auth', () => ({
  requireAuth: requireAuthMock,
  authErrorResponse: (authError: { error: string; status: number }) =>
    new Response(JSON.stringify({ error: authError.error, onboarding: 'https://imajin.ai/.well-known/agent.json' }), {
      status: authError.status,
      headers: { 'Content-Type': 'application/json' },
    }),
  agentCardUrl: () => 'https://imajin.ai/.well-known/agent.json',
}));

const { ProvisionErrorMock } = vi.hoisted(() => {
  class ProvisionErrorMock extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return { ProvisionErrorMock };
});
vi.mock('@/src/lib/auth/agent-provisioner', () => ({
  createProvision: createProvisionMock,
  listProvisions: listProvisionsMock,
  ProvisionError: ProvisionErrorMock,
}));

import { POST, GET } from '../route';

const OWNER = 'did:imajin:ryan';
const ENDPOINT = 'http://localhost:3000/auth/api/agents/provision';

type RouteRequest = Parameters<typeof POST>[0];

function makeRequest(method: string, body?: unknown): RouteRequest {
  return new Request(ENDPOINT, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as RouteRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /auth/api/agents/provision', () => {
  it('passes the raw human caller and explicit employee to the shared org provisioner and returns employeeDid', async () => {
    const org = 'did:imajin:org';
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, subtype: 'human', actingAs: org, actingAsRole: 'admin' } });
    createProvisionMock.mockResolvedValue({ provision: { id: 'prov_employee', servingDid: org, employeeDid: OWNER } });
    const response = await POST(makeRequest('POST', {
      servingDid: org, employeeDid: OWNER, name: 'Employee', harness: 'openclaw', placement: 'local', scopes: [],
    }));
    expect(response.status).toBe(201);
    expect(createProvisionMock).toHaveBeenCalledWith(expect.objectContaining({ servingDid: org, actorDid: OWNER, employeeDid: OWNER }));
    expect(await response.json()).toMatchObject({ provision: { servingDid: org, employeeDid: OWNER } });
  });
  it.each([
    { status: 400, error: 'employee_acceptance_required' },
    { status: 403, error: 'Active human employee membership required' },
  ])('preserves the employee refusal $status and its exact reason', async ({ status, error }) => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, actingAs: 'did:imajin:org', actingAsRole: 'owner' } });
    createProvisionMock.mockRejectedValue(new ProvisionErrorMock(error, status));
    const response = await POST(makeRequest('POST', {
      servingDid: 'did:imajin:org', employeeDid: 'did:imajin:other', name: 'Employee', harness: 'openclaw', placement: 'local', scopes: [],
    }));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });
  it.each([OWNER, 'did:imajin:org'])('forwards the explicit memory choice only under verified owner %s', async servingDid => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, ...(servingDid === OWNER ? {} : { actingAs: servingDid, actingAsRole: 'owner' }) } });
    createProvisionMock.mockResolvedValue({ provision: { id: 'prov_memory' } });
    const memoryEmbeddings = { connector: 'openai', model: 'text-embedding-3-small' };
    const response = await POST(makeRequest('POST', { servingDid, name: 'Memory', harness: 'openclaw',
      placement: 'local', scopes: [], memoryEmbeddings }));
    expect(response.status).toBe(201);
    expect(createProvisionMock).toHaveBeenCalledWith(expect.objectContaining({ servingDid, actorDid: OWNER, memoryEmbeddings }));
  });
  it('returns a provision collision as 409 with the add-suffix guidance, not a failed 201', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    createProvisionMock.mockRejectedValue(new ProvisionErrorMock('handle taken, add a suffix', 409));
    const response = await POST(makeRequest('POST', {
      servingDid: OWNER, name: 'Unrelated display name', handle: '', harness: 'nanoclaw', placement: 'local', scopes: [],
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'handle taken, add a suffix' });
  });

  it('returns the fresh local key separately from the provision with no-store', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    const keypair = { privateKey: crypto.randomUUID(), publicKey: crypto.randomUUID() };
    const provision = { id: 'prov_local', placement: 'local', agentDid: 'did:imajin:local' };
    createProvisionMock.mockResolvedValueOnce({ provision, keypair }).mockResolvedValueOnce({ provision });
    const body = { servingDid: OWNER, name: 'Local', harness: 'openclaw', placement: 'local', scopes: [], idempotencyKey: 'once' };
    const fresh = await POST(makeRequest('POST', body));
    expect(fresh.status).toBe(201);
    expect(fresh.headers.get('cache-control')).toBe('no-store');
    expect(await fresh.json()).toEqual({ provision, keypair });
    const replay = await POST(makeRequest('POST', body));
    expect(await replay.json()).toEqual({ provision });
  });

  it('rejects a caller acting under X-Acting-For agent delegation', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: 'did:imajin:agent', actingFor: OWNER } });

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: [] }));

    expect(res.status).toBe(403);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('rejects a servingDid that does not match the caller\u2019s own effective DID', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });

    const res = await POST(makeRequest('POST', { servingDid: 'did:imajin:someone-else', name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: [] }));

    expect(res.status).toBe(403);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('propagates an unauthenticated caller', async () => {
    requireAuthMock.mockResolvedValue({ error: 'Not authenticated', status: 401 });

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: [] }));

    expect(res.status).toBe(401);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('rejects a request missing servingDid', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });

    const res = await POST(makeRequest('POST', { name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: [] }));

    expect(res.status).toBe(400);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('rejects a request with a non-array scopes field', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: 'messages:write' }));

    expect(res.status).toBe(400);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('creates a provision for the directly authenticated owner', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    createProvisionMock.mockResolvedValue({ provision: { id: 'prov_1', status: 'awaiting_boot' } });

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'] }));

    expect(res.status).toBe(201);
    expect(createProvisionMock).toHaveBeenCalledWith(expect.objectContaining({ servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'] }));
    expect(await res.json()).toEqual({ provision: { id: 'prov_1', status: 'awaiting_boot' } });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('surfaces a lib-level ProvisionError with its own status code', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    createProvisionMock.mockRejectedValue(new ProvisionErrorMock('Unknown grant capabilities requested: bogus:scope', 400));

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: ['bogus:scope'] }));

    expect(res.status).toBe(400);
  });

  it('rejects an invalid JSON body', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });

    const res = await POST(new Request(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' }) as unknown as RouteRequest);

    expect(res.status).toBe(400);
    expect(createProvisionMock).not.toHaveBeenCalled();
  });

  it('returns 500 for an unexpected (non-ProvisionError) failure', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    createProvisionMock.mockRejectedValue(new Error('db exploded'));

    const res = await POST(makeRequest('POST', { servingDid: OWNER, name: 'Travel', harness: 'nanoclaw', placement: 'local', scopes: [] }));

    expect(res.status).toBe(500);
  });
});

describe('GET /auth/api/agents/provision', () => {
  it('lists provisions for the authenticated caller\u2019s own effective DID', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    listProvisionsMock.mockResolvedValue([{ id: 'prov_1' }]);

    const res = await GET(makeRequest('GET'));

    expect(listProvisionsMock).toHaveBeenCalledWith(OWNER);
    expect(await res.json()).toEqual({ provisions: [{ id: 'prov_1' }] });
  });

  it('propagates an unauthenticated caller', async () => {
    requireAuthMock.mockResolvedValue({ error: 'Not authenticated', status: 401 });

    const res = await GET(makeRequest('GET'));

    expect(res.status).toBe(401);
    expect(listProvisionsMock).not.toHaveBeenCalled();
  });

  it('returns 500 when listing fails unexpectedly', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    listProvisionsMock.mockRejectedValue(new Error('db exploded'));

    const res = await GET(makeRequest('GET'));

    expect(res.status).toBe(500);
  });
});

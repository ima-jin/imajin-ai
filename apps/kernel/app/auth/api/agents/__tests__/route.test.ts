import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/src/lib/auth/agent-app', () => ({ authorizeAgentApp: vi.fn() }));

// ─── Mocks ──────────────────────────────────────────────────────────────────
// vi.mock factories are hoisted; all referenced variables must come from vi.hoisted.

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  },
}));

const {
  mockSelectWhere,
  mockDbSelect,
  mockTxInsertValues,
  mockTransaction,
  mockRequireAuth,
  mockListGrantDetailsForDelegator,
  pushSelectResult,
  resetSelectQueue,
} = vi.hoisted(() => {
  let queue: unknown[][] = [];
  const pushSelectResult = (rows: unknown[]) => queue.push(rows);
  const resetSelectQueue = () => { queue = []; };

  function queryableResult(rows: unknown[]) {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      limit: (n: number) => Promise.resolve(rows.slice(0, n)),
      orderBy: () => Promise.resolve(rows),
    };
  }

  const mockSelectWhere = vi.fn(() => queryableResult(queue.length > 0 ? queue.shift()! : []));
  const mockDbSelect = vi.fn(() => ({
    from: vi.fn(() => ({
      where: mockSelectWhere,
      innerJoin: vi.fn(() => ({ where: mockSelectWhere })),
    })),
  }));

  const mockTxInsertValues = vi.fn().mockResolvedValue(undefined);
  const mockTransaction = vi.fn(async (fn: (tx: unknown) => Promise<void>) => {
    const tx = { insert: vi.fn(() => ({ values: mockTxInsertValues })) };
    return fn(tx);
  });


  const mockRequireAuth = vi.fn();
  const mockListGrantDetailsForDelegator = vi.fn().mockResolvedValue([]);

  return {
    mockSelectWhere,
    mockDbSelect,
    mockTxInsertValues,
    mockTransaction,
    mockRequireAuth,
    mockListGrantDetailsForDelegator,
    pushSelectResult,
    resetSelectQueue,
  };
});

vi.mock('@/src/db', () => ({
  db: {
    select: mockDbSelect,
    transaction: mockTransaction,
  },
  identities: {
    id: 'identities.id',
    handle: 'identities.handle',
    name: 'identities.name',
    createdAt: 'identities.createdAt',
    tier: 'identities.tier',
    subtype: 'identities.subtype',
    scope: 'identities.scope',
  },
  identityMembers: {
    identityDid: 'identityMembers.identityDid',
    memberDid: 'identityMembers.memberDid',
    role: 'identityMembers.role',
    removedAt: 'identityMembers.removedAt',
  },
  attestations: {
    subjectDid: 'attestations.subjectDid',
    type: 'attestations.type',
    payload: 'attestations.payload',
  },
  agentKnocks: {
    agentDid: 'agentKnocks.agentDid',
    declaredTarget: 'agentKnocks.declaredTarget',
    status: 'agentKnocks.status',
  },
  agentProvisions: { agentDid: 'agentProvisions.agentDid', employeeDid: 'agentProvisions.employeeDid' },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (...args: unknown[]) => ({ eq: args }),
  isNull: (...args: unknown[]) => ({ isNull: args }),
  inArray: (...args: unknown[]) => ({ inArray: args }),
}));

vi.mock('@imajin/auth', () => ({
  requireAuth: mockRequireAuth,
  authErrorResponse: (authError: { error: string; status: number }) =>
    new Response(JSON.stringify({ error: authError.error, onboarding: 'https://imajin.ai/.well-known/agent.json' }), {
      status: authError.status,
      headers: { 'Content-Type': 'application/json' },
    }),
  // Mirrors the real precedence in packages/auth/src/acting-did.ts (#1717):
  // a route that regresses to reading `identity.id` directly instead of
  // threading the whole identity through `resolveActingDid` fails these tests.
  resolveActingDid: (identity: { id: string; actingFor?: string; actingAs?: string }) =>
    identity.actingFor ?? identity.actingAs ?? identity.id,
  generateKeypair: () => ({ privateKey: 'priv-hex', publicKey: 'pub-hex' }),
}));

vi.mock('@/src/lib/auth/crypto', () => ({
  didFromPublicKey: (publicKey: string) => `did:imajin:${publicKey}`,
}));

vi.mock('@/src/lib/auth/grants', () => ({
  listGrantDetailsForDelegator: mockListGrantDetailsForDelegator,
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

// ─── Subject under test ──────────────────────────────────────────────────────

import { GET, POST } from '../route';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const PERSONAL_DID = 'did:imajin:ryan-personal';
const BUSINESS_DID = 'did:imajin:agrifortress';
const LOCAL_AGENT_DID = 'did:imajin:jin';
const EXTERNAL_AGENT_DID = 'did:imajin:boardy-agent';
const BASE_URL = 'https://test.imajin.ai/auth/api/agents';

function makeGetRequest(): Request {
  return new Request(BASE_URL, { method: 'GET' });
}

function makePostRequest(body: Record<string, unknown>): Request {
  return new Request(BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function grantDetail(overrides: Record<string, unknown> = {}) {
  return {
    grantId: 'grant_1',
    agentDid: LOCAL_AGENT_DID,
    delegatorDid: PERSONAL_DID,
    audience: { type: 'all' },
    onBehalfOf: [],
    issuedAt: '2026-08-01T00:00:00.000Z',
    expiresAt: '2026-09-01T00:00:00.000Z',
    status: 'active',
    revokedAt: null,
    lastUsedAt: null,
    capabilities: [{ capability: 'messages:write', status: 'active', revokedAt: null }],
    history: [{ event: 'issued', capability: null, actorDid: PERSONAL_DID, createdAt: '2026-08-01T00:00:00.000Z' }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSelectQueue();
  mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID } });
  mockTxInsertValues.mockResolvedValue(undefined);
  mockListGrantDetailsForDelegator.mockResolvedValue([]);
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
    const tx = { insert: vi.fn(() => ({ values: mockTxInsertValues })) };
    return fn(tx);
  });
});

describe('POST /auth/api/agents (#1717)', () => {
  it.each(['veteze-jin', 'ryan-artifact-jin', 'veteze-jin-veteze-jin', `${'x'.repeat(60)}-jin`])('accepts the exact full handle %s', async handle => {
    pushSelectResult([]);
    pushSelectResult([{ scope: 'actor', handle: 'ryan' }]);
    const response = await POST(makePostRequest({ handle }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ handle });
    expect(JSON.stringify(mockSelectWhere.mock.calls)).toContain(PERSONAL_DID);
  });

  it.each(['travel', 'ryan-artifact', 'ryan-jin-travel', 'ryan-jin-', 'ryan-jinx'])('rejects an API bypass with handle %s', async handle => {
    pushSelectResult([]);
    pushSelectResult([{ scope: 'actor', handle: 'ryan' }]);
    const response = await POST(makePostRequest({ handle, actingDid: BUSINESS_DID, provisionId: 'untrusted' }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Agent handle must end with -jin');
    expect(mockDbSelect).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it.each(['ryan-jin', 'artifact-jin', 'ryan-artifact-jin'])('retains the acting org provision boundary regardless of handle: %s', async handle => {
    mockRequireAuth.mockResolvedValue({
      identity: { id: PERSONAL_DID, handle: 'ryan', actingAs: BUSINESS_DID, actingAsRole: 'admin' },
    });
    pushSelectResult([]);
    pushSelectResult([{ scope: 'business', handle: 'artifact' }]);
    const response = await POST(makePostRequest({ handle }));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain('Provision agent');
    expect(JSON.stringify(mockSelectWhere.mock.calls)).toContain(BUSINESS_DID);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it.each(['', 'ab', 'x'.repeat(65), 'ryan-jin-!', 'Ryan-jin'])('rejects invalid full handle %s', async handle => {
    expect((await POST(makePostRequest({ handle }))).status).toBe(400);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('returns a readable duplicate error naming the requested handle', async () => {
    pushSelectResult([{ id: 'existing' }]);
    const response = await POST(makePostRequest({ handle: 'ryan-jin' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Handle @ryan-jin is already taken' });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('preserves unauthenticated denial before accessing storage', async () => {
    mockRequireAuth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
    expect((await POST(makePostRequest({ handle: 'ryan-jin' }))).status).toBe(401);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('owns the new agent under the raw session DID when not acting for anyone', async () => {
    pushSelectResult([]);
    pushSelectResult([{ scope: 'actor' }]);
    const res = await POST(makePostRequest({ handle: 'my-bot-jin' }));

    expect(res.status).toBe(201);
    expect(mockTransaction).toHaveBeenCalledOnce();
    const ownerRow = mockTxInsertValues.mock.calls[1][0] as Record<string, unknown>;
    expect(ownerRow.memberDid).toBe(PERSONAL_DID);
    expect(ownerRow.addedBy).toBe(PERSONAL_DID);
    const reverseRow = mockTxInsertValues.mock.calls[2][0] as Record<string, unknown>;
    expect(reverseRow.identityDid).toBe(PERSONAL_DID);
  });

  it('refuses plain org creation and directs the admin to Provision agent without minting', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, actingAs: BUSINESS_DID, actingAsRole: 'admin' } });
    pushSelectResult([]);
    pushSelectResult([{ scope: 'business' }]);

    const res = await POST(makePostRequest({ handle: 'business-bot-jin' }));

    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('Provision agent');
    expect(mockTxInsertValues).not.toHaveBeenCalled();
    expect(JSON.stringify(mockSelectWhere.mock.calls)).toContain(BUSINESS_DID);
  });

  it.each([
    { id: PERSONAL_DID, actingFor: BUSINESS_DID },
    { id: PERSONAL_DID, actingAs: BUSINESS_DID, actingAsRole: 'member' },
    { id: LOCAL_AGENT_DID, subtype: 'agent' },
  ])('refuses delegated/non-admin creation before accessing storage: %j', async identity => {
    mockRequireAuth.mockResolvedValue({ identity });
    expect((await POST(makePostRequest({ handle: 'business-bot-jin' }))).status).toBe(403);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('reports a transaction failure instead of claiming a partial creation succeeded', async () => {
    pushSelectResult([]);
    pushSelectResult([{ scope: 'actor' }]);
    mockTxInsertValues
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('membership insert failed'));
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
      const tx = { insert: vi.fn(() => ({ values: mockTxInsertValues })) };
      return fn(tx);
    });

    const res = await POST(makePostRequest({ handle: 'flaky-bot-jin' }));

    expect(res.status).toBe(500);
  });
});

describe('GET /auth/api/agents (#1717 acting-for scoping)', () => {
  it('returns personal owner metadata when no acting identity is selected', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, handle: 'ryan', name: 'Ryan' } });
    const body = await (await GET(makeGetRequest())).json();
    expect(body.delegator).toEqual({ did: PERSONAL_DID, handle: 'ryan', name: 'Ryan', isOrganization: false, actorDid: PERSONAL_DID });
  });

  it('does not substitute the personal handle or name for an org with missing metadata', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, handle: 'ryan', name: 'Ryan', actingAs: BUSINESS_DID } });
    const body = await (await GET(makeGetRequest())).json();
    expect(body.delegator).toMatchObject({ did: BUSINESS_DID, handle: null, name: null });
  });

  it('requires auth service access and returns the authenticated org delegator context', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, handle: 'ryan', actingAs: BUSINESS_DID, actingAsRole: 'owner' } });
    pushSelectResult([]); // owned agents
    pushSelectResult([]); // accepted knocks
    pushSelectResult([{ name: 'Agrifortress', handle: 'agrifortress' }]);
    const request = makeGetRequest();
    const res = await GET(request);
    expect(mockRequireAuth).toHaveBeenCalledWith(request, { service: 'auth' });
    expect(mockListGrantDetailsForDelegator).toHaveBeenCalledWith(BUSINESS_DID);
    expect((await res.json()).delegator).toEqual({
      did: BUSINESS_DID, name: 'Agrifortress', handle: 'agrifortress', isOrganization: true, actorDid: PERSONAL_DID,
    });
  });

  it('returns an auth-service denial before reading any agents', async () => {
    mockRequireAuth.mockResolvedValue({ error: 'Not authorized to act as this group', status: 403 });
    const res = await GET(makeGetRequest());
    expect(res.status).toBe(403);
    expect(mockDbSelect).not.toHaveBeenCalled();
    expect(mockListGrantDetailsForDelegator).not.toHaveBeenCalled();
  });
  it('lists agents owned by the acting-for DID, not the caller personal DID', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, actingFor: BUSINESS_DID } });

    const res = await GET(makeGetRequest());

    expect(res.status).toBe(200);
    expect(JSON.stringify(mockSelectWhere.mock.calls)).toContain(BUSINESS_DID);
    expect(JSON.stringify(mockSelectWhere.mock.calls)).not.toContain(PERSONAL_DID);
    expect(mockListGrantDetailsForDelegator).toHaveBeenCalledWith(BUSINESS_DID);
  });

  it('returns an empty grants-view list when the caller owns no agents and holds no grants', async () => {
    const res = await GET(makeGetRequest());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agents: [],
      delegator: { did: PERSONAL_DID, name: null, handle: null, isOrganization: false, actorDid: PERSONAL_DID },
    });
  });
});

describe('GET /auth/api/agents (#1887 grants-view: sibling topology)', () => {
  it.each([undefined, BUSINESS_DID])('exposes employeeDid from stored provisions, not acting selectors (%s)', async actingAs => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID, actingAs, actingAsRole: 'admin' } });
    pushSelectResult([{ did: LOCAL_AGENT_DID, handle: 'jin', name: 'Jin', createdAt: null, tier: 'preliminary', role: 'owner' }]);
    pushSelectResult([]); // knocks
    pushSelectResult([]); // external identity attestations
    pushSelectResult([]); // legacy membership
    if (actingAs) pushSelectResult([{ name: 'Business', handle: 'business' }]);
    pushSelectResult([{ agentDid: LOCAL_AGENT_DID, employeeDid: PERSONAL_DID }]);
    const response = await GET(makeGetRequest());
    expect(response.status).toBe(200);
    expect((await response.json()).agents[0].employeeDid).toBe(PERSONAL_DID);
  });
  it('embeds grants on an owned (local) agent and marks it internal by default', async () => {
    pushSelectResult([
      { did: LOCAL_AGENT_DID, handle: 'jin', name: 'Jin', createdAt: null, tier: 'preliminary', role: 'owner' },
    ]);
    mockListGrantDetailsForDelegator.mockResolvedValue([grantDetail()]);
    pushSelectResult([]); // acceptedKnockRows: no knocks
    // allAgentDids is non-empty (owned agent) -> attestations query + legacy membership query both run.
    pushSelectResult([]); // externalIdentityAttestations: none
    pushSelectResult([]); // legacyMembershipRows: none

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({
      did: LOCAL_AGENT_DID,
      role: 'owner',
      isExternal: false,
      externalDid: null,
      hasLegacyMembership: false,
    });
    expect(body.agents[0].grants).toHaveLength(1);
    expect(body.agents[0].grants[0].grantId).toBe('grant_1');
  });

  it('surfaces an external agent that only exists via a grant, never via identity_members ownership', async () => {
    pushSelectResult([]); // ownedRows: caller owns nothing locally
    mockListGrantDetailsForDelegator.mockResolvedValue([grantDetail({ agentDid: EXTERNAL_AGENT_DID })]);
    pushSelectResult([]); // acceptedKnockRows: no knocks
    pushSelectResult([
      { did: EXTERNAL_AGENT_DID, handle: null, name: 'Boardy', createdAt: null, tier: 'preliminary' },
    ]); // externalIdentityRows
    pushSelectResult([
      { subjectDid: EXTERNAL_AGENT_DID, payload: { external_did: 'did:web:boardy.ai' } },
    ]); // externalIdentityAttestations
    pushSelectResult([]); // legacyMembershipRows

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({
      did: EXTERNAL_AGENT_DID,
      role: 'grant',
      isExternal: true,
      externalDid: 'did:web:boardy.ai',
    });
  });

  it('merges a local and an external agent into one list, distinguished by the external-identity attestation', async () => {
    pushSelectResult([
      { did: LOCAL_AGENT_DID, handle: 'jin', name: 'Jin', createdAt: null, tier: 'preliminary', role: 'owner' },
    ]);
    mockListGrantDetailsForDelegator.mockResolvedValue([
      grantDetail({ agentDid: LOCAL_AGENT_DID }),
      grantDetail({ grantId: 'grant_2', agentDid: EXTERNAL_AGENT_DID }),
    ]);
    pushSelectResult([]); // acceptedKnockRows: no knocks
    pushSelectResult([
      { did: EXTERNAL_AGENT_DID, handle: null, name: 'Boardy', createdAt: null, tier: 'preliminary' },
    ]); // externalIdentityRows (only the non-owned agent)
    pushSelectResult([
      { subjectDid: EXTERNAL_AGENT_DID, payload: { external_did: 'did:web:boardy.ai' } },
    ]); // externalIdentityAttestations
    pushSelectResult([]); // legacyMembershipRows

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents.map((a: { did: string }) => a.did).sort()).toEqual(
      [LOCAL_AGENT_DID, EXTERNAL_AGENT_DID].sort(),
    );
    const local = body.agents.find((a: { did: string }) => a.did === LOCAL_AGENT_DID);
    const external = body.agents.find((a: { did: string }) => a.did === EXTERNAL_AGENT_DID);
    expect(local.isExternal).toBe(false);
    expect(external.isExternal).toBe(true);
  });

  it('flags an agent that is still reachable only via the #1887 dual-read membership fallback', async () => {
    pushSelectResult([
      { did: LOCAL_AGENT_DID, handle: 'jin', name: 'Jin', createdAt: null, tier: 'preliminary', role: 'owner' },
    ]);
    mockListGrantDetailsForDelegator.mockResolvedValue([]); // no grant issued yet
    pushSelectResult([]); // acceptedKnockRows: no knocks
    pushSelectResult([]); // externalIdentityAttestations
    pushSelectResult([{ memberDid: LOCAL_AGENT_DID }]); // legacyMembershipRows: still has role='agent' membership

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents[0]).toMatchObject({ did: LOCAL_AGENT_DID, hasLegacyMembership: true, grants: [] });
  });

  it('includes revoked/expired grants on an agent — the record does not disappear because the authority did', async () => {
    pushSelectResult([
      { did: LOCAL_AGENT_DID, handle: 'jin', name: 'Jin', createdAt: null, tier: 'preliminary', role: 'owner' },
    ]);
    mockListGrantDetailsForDelegator.mockResolvedValue([
      grantDetail({ grantId: 'grant_revoked', status: 'revoked', revokedAt: '2026-08-15T00:00:00.000Z' }),
    ]);
    pushSelectResult([]); // acceptedKnockRows: no knocks
    pushSelectResult([]);
    pushSelectResult([]);

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents[0].grants).toHaveLength(1);
    expect(body.agents[0].grants[0]).toMatchObject({ grantId: 'grant_revoked', status: 'revoked' });
  });
});

describe('GET /auth/api/agents (#1894 knock-accepted zero-grant visibility)', () => {
  it('surfaces a knock-accepted agent that holds zero grants — the accept-without-grant invariant must not hide it', async () => {
    pushSelectResult([]); // ownedRows: caller owns nothing locally
    pushSelectResult([{ agentDid: EXTERNAL_AGENT_DID }]); // acceptedKnockRows: accepted, no grant
    mockListGrantDetailsForDelegator.mockResolvedValue([]); // zero grants issued
    pushSelectResult([
      { did: EXTERNAL_AGENT_DID, handle: null, name: 'Boardy', createdAt: null, tier: 'preliminary' },
    ]); // externalIdentityRows
    pushSelectResult([
      { subjectDid: EXTERNAL_AGENT_DID, payload: { external_did: 'did:web:boardy.ai' } },
    ]); // externalIdentityAttestations
    pushSelectResult([]); // legacyMembershipRows

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({
      did: EXTERNAL_AGENT_DID,
      role: 'connected',
      isExternal: true,
      externalDid: 'did:web:boardy.ai',
      hasLegacyMembership: false,
    });
    expect(body.agents[0].grants).toEqual([]);
  });

  it('deduplicates an agent that is both knock-accepted and grant-holding, never listing it twice', async () => {
    pushSelectResult([]); // ownedRows
    pushSelectResult([{ agentDid: EXTERNAL_AGENT_DID }]); // acceptedKnockRows
    mockListGrantDetailsForDelegator.mockResolvedValue([grantDetail({ agentDid: EXTERNAL_AGENT_DID })]);
    pushSelectResult([
      { did: EXTERNAL_AGENT_DID, handle: null, name: 'Boardy', createdAt: null, tier: 'preliminary' },
    ]); // externalIdentityRows
    pushSelectResult([]); // externalIdentityAttestations
    pushSelectResult([]); // legacyMembershipRows

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({ did: EXTERNAL_AGENT_DID, role: 'grant' });
  });

  it('does not surface a knock-accepted agent for a different target DID', async () => {
    mockRequireAuth.mockResolvedValue({ identity: { id: PERSONAL_DID } });
    pushSelectResult([]); // ownedRows
    pushSelectResult([]); // acceptedKnockRows: none for this actingDid

    const res = await GET(makeGetRequest());
    const body = await res.json();

    expect(body.agents).toEqual([]);
  });
});

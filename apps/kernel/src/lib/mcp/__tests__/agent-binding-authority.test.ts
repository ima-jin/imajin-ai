import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }) },
  identities: {}, identityMembers: {}, attestations: {}, registryApps: {},
}));
vi.mock('@/src/lib/auth/agent-service', () => ({ listServiceOf: vi.fn() }));
vi.mock('@/src/lib/kernel/connection-principal', () => ({ resolveConnectionPrincipal: vi.fn() }));

import { mcpOAuthContext } from '../agent-binding';
import { listServiceOf } from '@/src/lib/auth/agent-service';

const payload = {
  sub: 'did:imajin:caller', azp: 'did:imajin:app', scope: 'warp:read', attestationId: 'legacy',
};

beforeEach(() => vi.resetAllMocks());

describe('unbound MCP OAuth human authority', () => {
  it.each(['agent', 'presence'])('rejects an unbound %s token identically', async (subtype) => {
    mocks.limit.mockResolvedValue([{ id: payload.sub, scope: 'actor', subtype }]);
    await expect(mcpOAuthContext(payload)).rejects.toMatchObject({
      code: 'agent_authorization_required', status: 403,
    });
  });

  it('keeps legacy human OAuth bound to its own DID and app scopes', async () => {
    mocks.limit.mockResolvedValue([{ id: payload.sub, scope: 'actor', subtype: 'human' }]);
    expect(await mcpOAuthContext(payload)).toEqual({
      did: payload.sub, appDid: payload.azp, scopes: new Set(['warp:read']),
    });
  });
});

describe('#3321 — consent-bound legacy capture scopes', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('matches exact alias consent while retaining principal %s', async (principalDid) => {
    const binding = { agentDid: payload.sub, principalDid, consentedByDid: 'did:imajin:human' };
    vi.mocked(listServiceOf).mockResolvedValue([principalDid]);
    function setup() {
      mocks.limit.mockReset().mockResolvedValueOnce([{
        issuerDid: payload.sub, subjectDid: payload.azp, type: 'app.authorized', revokedAt: null,
        payload: { scopes: ['inference:read'], agentBinding: binding },
      }]).mockResolvedValueOnce([{ id: 'client' }]);
    }
    setup();
    const bound = { ...payload, actingFor: principalDid, scope: 'intent-capture:read' };
    expect(await mcpOAuthContext(bound)).toMatchObject({ did: payload.sub, actingFor: principalDid });
    for (const scope of ['intent-capture:write', 'infer:chat']) {
      setup();
      await expect(mcpOAuthContext({ ...bound, scope })).rejects.toMatchObject({ code: 'agent_authorization_required' });
    }
  });
});

describe('consent-bound MCP agent authority (#3599)', () => {
  const binding = {
    agentDid: payload.sub, principalDid: 'did:imajin:artifact', consentedByDid: 'did:imajin:employee',
  };
  const bound = { ...payload, scope: 'discovery:read', actingFor: binding.principalDid };

  function consent(patch: Record<string, unknown> = {}) {
    return {
      id: payload.attestationId, issuerDid: payload.sub, subjectDid: payload.azp,
      type: 'app.authorized', revokedAt: null,
      payload: { scopes: ['discovery:read'], agentBinding: binding }, ...patch,
    };
  }

  beforeEach(() => {
    mocks.limit.mockResolvedValueOnce([consent()]).mockResolvedValueOnce([{ id: 'registered-client' }]);
    vi.mocked(listServiceOf).mockResolvedValue([binding.principalDid]);
  });

  it('keeps the agent subject and only consented scopes while selecting org custody', async () => {
    expect(await mcpOAuthContext(bound)).toEqual({
      did: payload.sub, appDid: payload.azp, actingFor: binding.principalDid,
      authorizationId: payload.attestationId, scopes: new Set(['discovery:read']),
    });
  });

  it.each([
    { revokedAt: new Date() },
    { expiresAt: new Date(0) },
    { subjectDid: 'did:imajin:foreign-client' },
    { issuerDid: 'did:imajin:foreign-agent' },
    { payload: { scopes: ['discovery:read'], agentBinding: { ...binding, agentDid: 'did:imajin:foreign-agent' } } },
  ])('rejects revoked, expired or foreign consent %#', async patch => {
    mocks.limit.mockReset().mockResolvedValueOnce([consent(patch)]);
    await expect(mcpOAuthContext(bound)).rejects.toMatchObject({ code: 'agent_authorization_required', status: 403 });
  });

  it('rejects scopes wider than the recorded consent', async () => {
    await expect(mcpOAuthContext({ ...bound, scope: 'discovery:read warp:dispatch' }))
      .rejects.toMatchObject({ code: 'agent_authorization_required', status: 403 });
  });

  it('rejects a foreign org selector rather than borrowing that org authority', async () => {
    await expect(mcpOAuthContext({ ...bound, actingFor: 'did:imajin:foreign-org' }))
      .rejects.toMatchObject({ code: 'agent_authorization_required', status: 403 });
  });

  it('rejects a removed assignment even if the token and consent remain valid', async () => {
    vi.mocked(listServiceOf).mockResolvedValue([]);
    await expect(mcpOAuthContext(bound)).rejects.toMatchObject({ code: 'agent_assignment_required', status: 403 });
  });
});

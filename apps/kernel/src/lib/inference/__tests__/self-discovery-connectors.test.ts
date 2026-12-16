import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const h = vi.hoisted(() => ({
  registrations: vi.fn(), registration: vi.fn(), access: vi.fn(), principal: vi.fn(),
  http: vi.fn(), grant: vi.fn(), credential: vi.fn(), mcp: vi.fn(), app: vi.fn(),
  identity: vi.fn(), grants: vi.fn(), pin: vi.fn(),
}));
vi.mock('../self-discovery-grants', () => ({ readDiscoveryGrants: h.grants }));
vi.mock('@/src/lib/kernel/grant-connection-pins', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/kernel/grant-connection-pins')>(),
  resolveGrantConnectionPin: h.pin,
}));
vi.mock('../route-discovery-store', () => ({ readInferencePrincipal: h.identity }));
vi.mock('@/src/db', () => ({ db: {} }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  listConnectorRegistrations: h.registrations, readConnectorRegistration: h.registration,
}));
vi.mock('@/src/lib/kernel/external-mcp-authority', () => ({ authorizeExternalMcpAccess: h.access }));
vi.mock('@/src/lib/kernel/connection-principal', () => ({ resolveConnectionPrincipal: h.principal }));
vi.mock('@/src/lib/kernel/member-connection-gate', () => ({
  POSTMAN_CONNECTION: { provider: 'external-mcp-postman', scope: 'connectors:mcp:read' },
  requireConnectionApp: h.app,
}));
vi.mock('@/src/lib/mcp/mcp-grant', () => ({ resolveActiveMcpGrant: h.mcp }));
vi.mock('../http-connector-authority', () => ({
  httpConnectorAuthority: h.http, httpCredentialAuthorized: h.credential,
}));
vi.mock('../brain', () => ({
  listBrainConnectors: () => ['anthropic', 'openai', 'gemini', 'xai', 'zai', 'moonshot', 'local', 'openrouter'],
}));
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';
import { listDiscoveryConnectorMetadata, discoveryExternalConnection, listDiscoveryDelegatedConnectors } from '../self-discovery-connectors';
import { ConnectionPinError } from '@/src/lib/kernel/grant-connection-pins';
import { currentConnectionSlot } from '@/src/lib/kernel/connector-connection-context';
import type { InferenceAuthContext } from '../auth';
import { upstreamBinding, upstreamProvider, UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE } from '@/src/lib/kernel/app-upstream-policy';

const actor = 'did:imajin:agent';
const org = 'did:imajin:org';
const target = { provider: 'external-mcp-postman', scope: 'connectors:mcp:read' };
const context: InferenceAuthContext = { ownerDid: actor, caller: { actorDid: actor } };

beforeEach(() => {
  vi.resetAllMocks();
  h.registrations.mockResolvedValue([]);
  h.grants.mockResolvedValue([]);
  h.principal.mockResolvedValue({ ownerDid: actor });
  h.access.mockRejectedValue(new ExternalMcpError(403, 'Private exception', 'connection_not_loaded'));
  h.http.mockResolvedValue({ grant: h.grant, fields: () => [] });
  h.grant.mockResolvedValue(false);
  h.credential.mockResolvedValue(false);
  h.mcp.mockResolvedValue(false);
  h.identity.mockImplementation(async did => ({ did, scope: did === org ? 'business' : 'actor' }));
});

const grantor = 'did:imajin:ryan';
const appContext: InferenceAuthContext = {
  ...context, appDid: actor, toolAuth: { scopes: ['github:read', 'github:write'], serviceToken: false },
};
const delegatedGrant = {
  grantId: 'grant-one', grantorDid: grantor, scope: 'github:read',
  connectionPins: { github: 'artifact' }, audience: { type: 'all' },
};

describe('grant-reachable connector metadata', () => {
  beforeEach(() => {
    h.grants.mockResolvedValue([delegatedGrant, { ...delegatedGrant, scope: 'github:write' }]);
    h.registration.mockResolvedValue({ status: 'active', label: 'Artifact', accountEmail: 'ryan@example.test' });
    h.grant.mockResolvedValue(true);
    h.credential.mockResolvedValue(true);
  });

  it.each([false, true])('reports grantor, granted scopes and the pinned slot (acting as org: %s)', async actingAsOrg => {
    const selected = actingAsOrg ? { ...appContext, ownerDid: org, caller: { actorDid: actor, actingAs: org } } : appContext;
    h.grant.mockImplementation(async (did, scope) => {
      expect(currentConnectionSlot('github', did)).toBe('artifact');
      return scope === 'github:read';
    });
    h.credential.mockImplementation(async (_authority, did) => {
      expect(currentConnectionSlot('github', did)).toBe('artifact');
      return true;
    });
    const rows = await listDiscoveryDelegatedConnectors(selected);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      grantId: 'grant-one', grantorDid: grantor, ownerDid: grantor, provider: 'github', slot: 'artifact',
      grantedScopes: ['github:read', 'github:write'], authorizedScopes: ['github:read'],
      usable: true, grantStatus: 'granted', authority: 'delegated', credentialStatus: 'not-probed',
      label: 'Artifact', accountEmail: 'ryan@example.test',
    });
    expect(h.grants).toHaveBeenCalledWith(actor);
    expect(h.pin).toHaveBeenCalledWith(grantor, actor, 'github', 'artifact');
    expect(h.registration).toHaveBeenCalledWith(grantor, 'github', 'artifact');
    expect(currentConnectionSlot('github', grantor)).toBe('primary');
  });

  it('uses primary for unpinned grants, including legacy credentials without a registry row', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, connectionPins: null }]);
    h.registration.mockResolvedValue(undefined);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0]).toMatchObject({ slot: 'primary', usable: true });
    expect(h.registration).toHaveBeenCalledWith(grantor, 'github', 'primary');
  });

  it.each([false, true])('uses org Warp custody for an unpinned grant regardless of inference selector (%s)', async actingAsOrg => {
    h.grant.mockResolvedValue(false);
    h.credential.mockResolvedValue(false);
    h.grants.mockResolvedValue([{ ...delegatedGrant, grantorDid: org, scope: 'warp:dispatch', connectionPins: null }]);
    h.principal.mockResolvedValue({ ownerDid: org, orgContext: { assignedAgentDid: actor } });
    h.access.mockResolvedValue({ row: { ownerDid: org }, custodyId: randomUUID() });
    const rows = await listDiscoveryDelegatedConnectors({
      ...appContext, ...(actingAsOrg ? { caller: { actorDid: actor, actingAs: org } } : {}),
      toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    });
    expect(rows[0]).toMatchObject({
      grantId: 'grant-one', grantorDid: org, ownerDid: org, provider: 'warp', slot: 'primary',
      authority: 'org-held', configured: true, grantStatus: 'granted', usable: true,
      authorizedScopes: ['warp:dispatch'], credentialStatus: 'not-probed',
    });
    expect(h.access).toHaveBeenCalledWith(expect.anything(), {
      memberDid: actor, caller: { actorDid: actor, actingFor: org },
    }, { provider: 'warp', scope: 'warp:dispatch', service: 'warp' });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it('retains the personal Warp grant and custody predicates', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, scope: 'warp:dispatch', connectionPins: null }]);
    h.principal.mockResolvedValue({ ownerDid: grantor });
    const rows = await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    });
    expect(rows[0]).toMatchObject({ ownerDid: grantor, authority: 'delegated', usable: true });
    expect(h.grant).toHaveBeenCalledWith(grantor, 'warp:dispatch');
    expect(h.access).not.toHaveBeenCalled();
  });

  it('does not turn an org Warp delegation into a missing token scope', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, grantorDid: org, scope: 'warp:dispatch', connectionPins: null }]);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0]).toMatchObject({
      ownerDid: org, usable: false, reason: { code: 'tool_scope_required' },
    });
    expect(h.principal).not.toHaveBeenCalled();
    expect(h.access).not.toHaveBeenCalled();
  });

  it('reports loaded org Warp custody as unavailable when the node grant is revoked', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, grantorDid: org, scope: 'warp:dispatch', connectionPins: null }]);
    h.principal.mockResolvedValue({ ownerDid: org, orgContext: { assignedAgentDid: actor } });
    h.access.mockResolvedValue({ row: { ownerDid: org }, custodyId: null });
    expect((await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    }))[0]).toMatchObject({
      ownerDid: org, configured: true, usable: false, reason: { code: 'credential_unavailable' },
    });
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each(['agent_not_assigned', 'service_not_allowed', 'identity_inactive'])('refuses org Warp %s without personal fallback', async code => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, grantorDid: org, scope: 'warp:dispatch', connectionPins: null }]);
    h.principal.mockRejectedValue(new ExternalMcpError(403, randomUUID(), code));
    const rows = await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    });
    expect(rows[0]).toMatchObject({ ownerDid: org, usable: false, reason: { code } });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.access).not.toHaveBeenCalled();
  });

  it('does not claim org Warp primary custody satisfies a non-primary pin', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, grantorDid: org, scope: 'warp:dispatch', connectionPins: { warp: 'other' } }]);
    h.principal.mockResolvedValue({ ownerDid: org, orgContext: { assignedAgentDid: actor } });
    const rows = await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    });
    expect(rows[0]).toMatchObject({ slot: 'other', usable: false, reason: { code: 'connection_pin_unavailable' } });
    expect(h.access).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'connection_pin_unavailable'],
    [{ status: 'removed' }, 'connection_pin_unavailable'],
    [{ status: 'suspended' }, 'connection_suspended'],
    [{ status: 'active', orgSuspendedAt: new Date() }, 'connection_suspended'],
    [{ status: 'active', revokedAt: new Date() }, 'connection_pin_unavailable'],
    [{ status: 'active', expiresAt: new Date(0) }, 'connection_pin_unavailable'],
  ])('denies unavailable selected slots without checking primary %#', async (registration, code) => {
    h.registration.mockResolvedValue(registration);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0]).toMatchObject({
      slot: 'artifact', usable: false, grantStatus: 'denied', reason: { code },
    });
    expect(h.registration).toHaveBeenCalledTimes(1);
    expect(h.grant).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each(['connection_pin_unavailable', 'connection_pin_conflict', 'connection_pin_mismatch', 'connection_pin_invalid'])(
    'preserves the execution pin denial %s without private details', async code => {
      const privateValue = randomUUID();
      h.pin.mockRejectedValue(new ConnectionPinError(`${code}: ${privateValue}`));
      const rows = await listDiscoveryDelegatedConnectors(appContext);
      expect(rows[0]).toMatchObject({ usable: false, reason: { code } });
      expect(JSON.stringify(rows)).not.toContain(privateValue);
      expect(h.registration).not.toHaveBeenCalled();
    },
  );

  it('never enumerates grants for a session caller', async () => {
    expect(await listDiscoveryDelegatedConnectors(context)).toEqual([]);
    expect(h.grants).not.toHaveBeenCalled();
  });

  it.each([undefined, ['infer:completions']])('requires an explicit tool scope ceiling (%j)', async scopes => {
    expect((await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: scopes ? { scopes, serviceToken: false } : undefined,
    }))[0]).toMatchObject({ usable: false, reason: { code: 'tool_scope_required' } });
    expect(h.registration).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it('does not probe or authorize scopes outside the token ceiling', async () => {
    const rows = await listDiscoveryDelegatedConnectors({ ...appContext, toolAuth: { scopes: ['github:read'], serviceToken: false } });
    expect(rows[0].authorizedScopes).toEqual(['github:read']);
    expect(h.grant).not.toHaveBeenCalledWith(grantor, 'github:write');
  });

  it('does not treat a restricted audience as blanket tool access', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, audience: { type: 'dids', values: [org] } }]);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0]).toMatchObject({
      usable: false, reason: { code: 'grant_audience_required' },
    });
    expect(h.registration).not.toHaveBeenCalled();
  });

  it('denies revoked connector scopes and unavailable custody with existing reason codes', async () => {
    h.grant.mockResolvedValue(false);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0].reason?.code).toBe('tool_scope_required');
    h.grant.mockResolvedValue(true);
    h.credential.mockResolvedValue(false);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0].reason?.code).toBe('credential_unavailable');
  });

  it('allowlists metadata instead of spreading registration or grant credentials', async () => {
    const privateValue = randomUUID();
    h.registration.mockResolvedValue({
      status: 'active', label: 'Artifact', sealedKeyField: privateValue, accessToken: privateValue,
      refreshToken: privateValue, accountTokens: privateValue, ciphertext: privateValue,
    });
    h.grants.mockResolvedValue([{ ...delegatedGrant, secret: privateValue }]);
    const rows = await listDiscoveryDelegatedConnectors(appContext);
    expect(JSON.stringify(rows)).not.toContain(privateValue);
    expect(rows[0]).not.toHaveProperty('sealedKeyField');
    expect(rows[0]).not.toHaveProperty('accountTokens');
  });

  it('skips non-connector capabilities and keeps distinct grants and grantors separate', async () => {
    h.grants.mockResolvedValue([
      delegatedGrant, { ...delegatedGrant, grantId: 'grant-two', grantorDid: org },
      { ...delegatedGrant, scope: 'attest:app:note' },
    ]);
    const rows = await listDiscoveryDelegatedConnectors(appContext);
    expect(rows.map(row => row.grantorDid)).toEqual([grantor, org]);
  });

  it('isolates two agents and two grantors even with acting selectors for the other principal', async () => {
    const secondAgent = 'did:imajin:agent-two';
    h.grants.mockImplementation(async did => did === actor ? [delegatedGrant]
      : [{ ...delegatedGrant, grantId: 'grant-two', grantorDid: org }]);
    const first = await listDiscoveryDelegatedConnectors({
      ...appContext, ownerDid: org, caller: { actorDid: actor, actingAs: org, actingFor: secondAgent },
    });
    const second = await listDiscoveryDelegatedConnectors({
      ...appContext, appDid: secondAgent, ownerDid: grantor, caller: { actorDid: secondAgent, actingAs: grantor },
    });
    expect(first.map(row => row.grantorDid)).toEqual([grantor]);
    expect(second.map(row => row.grantorDid)).toEqual([org]);
    expect(h.grants.mock.calls).toEqual([[actor], [secondAgent]]);
  });

  it('does not invent an HTTP authority for an unsupported connector', async () => {
    h.http.mockResolvedValue(undefined);
    expect((await listDiscoveryDelegatedConnectors(appContext))[0]).toMatchObject({
      usable: false, reason: { code: 'tool_scope_required' },
    });
  });

  it('uses native MCP metadata without probing credentials', async () => {
    h.grants.mockResolvedValue([{ ...delegatedGrant, scope: 'connections:read', connectionPins: null }]);
    h.http.mockResolvedValue(undefined);
    h.mcp.mockResolvedValue(true);
    const rows = await listDiscoveryDelegatedConnectors({
      ...appContext, toolAuth: { scopes: ['connections:read'], serviceToken: false },
    });
    expect(rows[0]).toMatchObject({ provider: 'mcp', slot: 'primary', usable: true });
    expect(h.mcp).toHaveBeenCalledWith(grantor, 'connections:read', actor);
    expect(h.credential).not.toHaveBeenCalled();
  });

  it('sanitizes expected authorization denies but propagates storage failures', async () => {
    h.grant.mockRejectedValue(new ExternalMcpError(403, randomUUID(), 'identity_inactive'));
    expect((await listDiscoveryDelegatedConnectors(appContext))[0].reason?.code).toBe('identity_inactive');
    h.grant.mockRejectedValue(new Error('Unavailable'));
    await expect(listDiscoveryDelegatedConnectors(appContext)).rejects.toThrow('Unavailable');
    h.grants.mockRejectedValue(new Error('Unavailable'));
    await expect(listDiscoveryDelegatedConnectors(appContext)).rejects.toThrow('Unavailable');
  });
});

describe('read-only connector authority projection', () => {
  it.each(['business', 'community', 'family'])('never projects %s-owned registrations as personal connectors, with or without a prefix', async scope => {
    h.identity.mockResolvedValue({ did: org, scope });
    h.registrations.mockResolvedValue([
      { ownerDid: org, provider: 'anthropic', status: 'active' },
      { ownerDid: org, provider: 'future-family', status: 'active' },
      { ownerDid: org, provider: 'org-held-future', status: 'active' },
    ]);
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(rows.some(row => ['anthropic', 'future-family', 'org-held-future'].includes(row.provider))).toBe(false);
    expect(h.identity).not.toHaveBeenCalled();
  });

  it('does not infer org ownership from a provider prefix on a personal-owned registration', async () => {
    h.registrations.mockResolvedValue([{ ownerDid: actor, provider: 'future', status: 'active' }]);
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(rows.find(row => row.provider === 'future')).toMatchObject({
      ownerDid: actor, usable: null, grantStatus: 'not-evaluated',
    });
    expect(h.identity).not.toHaveBeenCalled();
  });

  it('distinguishes configured from usable and never spreads registry fields', async () => {
    const privateValue = randomUUID();
    h.registrations.mockResolvedValue([
      { ownerDid: actor, provider: 'warp', status: 'active', sealedKeyField: privateValue },
      { ownerDid: actor, provider: 'future-family', status: 'active', sealedKeyField: privateValue },
      { ownerDid: org, provider: 'org-held-warp', status: 'active' }, { provider: 'anthropic-billing', status: 'active' },
    ]);
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(h.registrations).toHaveBeenCalledWith(actor);
    expect(h.registration).not.toHaveBeenCalled();
    expect(rows.find(row => row.provider === 'warp')).toMatchObject({
      family: 'http', configured: true, grantStatus: 'denied', usable: false,
      fix: { href: '/auth/connectors/warp', actingDid: actor },
    });
    expect(rows.find(row => row.provider === 'future-family')).toMatchObject({
      family: 'http', configured: true, grantStatus: 'not-evaluated', usable: null,
    });
    expect(rows.some(row => ['org-held-warp', 'anthropic-billing', 'anthropic', 'openai'].includes(row.provider))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(privateValue);
    expect(JSON.stringify(rows)).not.toContain('Private exception');
  });

  it('does not turn inference scope into tool authority or inspect private principal configuration', async () => {
    const rows = await listDiscoveryConnectorMetadata({
      ownerDid: org, appDid: 'did:imajin:app', caller: { actorDid: actor, actingAs: org },
      toolAuth: { scopes: ['infer:completions'], serviceToken: false },
    });
    expect(rows.every(row => row.usable === false)).toBe(true);
    expect(h.access).not.toHaveBeenCalled();
    expect(h.http).not.toHaveBeenCalled();
    expect(h.principal).not.toHaveBeenCalled();
    expect(h.registration).not.toHaveBeenCalled();
    expect(h.registrations).toHaveBeenCalledTimes(1);
    expect(h.registrations).toHaveBeenCalledWith(actor);
  });

  it('fails closed when an app context has no verified token ceiling', async () => {
    const rows = await listDiscoveryConnectorMetadata({ ...context, appDid: 'did:imajin:app' });
    expect(rows.every(row => row.usable === false)).toBe(true);
    expect(h.access).not.toHaveBeenCalled();
  });

  it('uses the HTTP call predicate and current custody metadata instead of configuration as authority', async () => {
    h.grant.mockResolvedValue(true);
    h.credential.mockResolvedValue(true);
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(rows.find(row => row.provider === 'typesafe')).toMatchObject({
      authority: 'own-key', grantStatus: 'granted', usable: true,
      authorizedScopes: ['typesafe:decide'], credentialStatus: 'not-probed',
    });
    expect(h.grant).toHaveBeenCalledWith(actor, 'typesafe:decide');
    h.credential.mockResolvedValue(false);
    const revoked = await listDiscoveryConnectorMetadata(context);
    expect(revoked.find(row => row.provider === 'typesafe')).toMatchObject({
      usable: false, reason: { code: 'credential_unavailable' },
    });
  });

  it('keeps HTTP token scopes narrower than manifest grants', async () => {
    h.grant.mockResolvedValue(true);
    h.credential.mockResolvedValue(true);
    const rows = await listDiscoveryConnectorMetadata({
      ...context, appDid: 'did:imajin:app', toolAuth: { scopes: ['discord:read'], serviceToken: false },
    });
    expect(rows.find(row => row.provider === 'discord')?.authorizedScopes).toEqual(['discord:read']);
    expect(h.grant).not.toHaveBeenCalledWith(actor, 'discord:post');
    expect(rows.find(row => row.provider === 'typesafe')?.usable).toBe(false);
  });

  it('projects native MCP grants without any credential check', async () => {
    h.mcp.mockImplementation(async (_did, scope) => scope === 'connections:read');
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(rows.find(row => row.provider === 'mcp')).toMatchObject({
      usable: true, authority: 'own-key', authorizedScopes: ['connections:read'],
    });
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each([
    ['agent_not_assigned', '/auth/agents'], ['service_not_allowed', '/auth/agents'],
    ['org_membership_required', '/auth/members'],
    ['org_grant_required', '/auth/connectors#org-connector-external-mcp-postman-grants'],
    ['identity_inactive', '/auth/members'], ['connection_suspended', '/auth/members'],
  ] as const)('provides an existing fixing control for %s without exposing exception details', async (code, href) => {
    h.access.mockRejectedValue(new ExternalMcpError(403, randomUUID(), code));
    expect(await discoveryExternalConnection(context, target, 'mcp')).toMatchObject({
      usable: false, configurationStatus: 'not-disclosed', reason: { code }, fix: { href },
    });
  });

  it.each([
    [{ ownerDid: actor }, 'own-key', actor],
    [{ ownerDid: org, orgContext: { assignedAgentDid: actor } }, 'org-held', org],
    [{ ownerDid: org, orgContext: { memberDid: actor } }, 'member-grant', org],
    [{ ownerDid: 'did:imajin:human' }, 'delegated', 'did:imajin:human'],
  ] as const)('uses the resolved principal authority lane %#', async (principal, authority, ownerDid) => {
    h.principal.mockResolvedValue(principal);
    h.access.mockResolvedValue({ row: { ownerDid, sealedKeyField: randomUUID() }, custodyId: randomUUID() });
    const row = await discoveryExternalConnection(context, target, 'mcp');
    expect(row).toMatchObject({ authority, ownerDid, configured: true, usable: true });
    expect(row).not.toHaveProperty('sealedKeyField');
    expect(row).not.toHaveProperty('custodyId');
  });

  it('keeps configured true when custody is revoked and refuses to invent usability', async () => {
    h.access.mockResolvedValue({ row: { ownerDid: actor }, custodyId: null });
    expect(await discoveryExternalConnection(context, target, 'mcp')).toMatchObject({
      configured: true, usable: false, configurationStatus: 'configured',
      reason: { code: 'credential_unavailable' },
    });
  });

  it('uses Warp assigned-personal ownership only after the real assignment and grant checks pass', async () => {
    h.principal.mockResolvedValue({ ownerDid: 'did:imajin:human' });
    h.grant.mockResolvedValue(true);
    h.credential.mockResolvedValue(true);
    h.registration.mockResolvedValue({ status: 'active' });
    const rows = await listDiscoveryConnectorMetadata({
      ownerDid: 'did:imajin:human', caller: { actorDid: actor, actingFor: 'did:imajin:human' },
    });
    expect(rows.find(row => row.provider === 'warp')).toMatchObject({
      ownerDid: 'did:imajin:human', authority: 'delegated', configured: true, usable: true,
    });
    expect(h.registration).not.toHaveBeenCalled();
  });

  it('projects the org Warp call gate instead of the personal scope predicate', async () => {
    h.principal.mockResolvedValue({ ownerDid: org, orgContext: { assignedAgentDid: actor } });
    h.access.mockResolvedValue({ row: { ownerDid: org }, custodyId: randomUUID() });
    const rows = await listDiscoveryConnectorMetadata({ ownerDid: org, caller: { actorDid: actor, actingAs: org } });
    expect(rows.find(row => row.provider === 'warp')).toMatchObject({ ownerDid: org, authority: 'org-held', usable: true });
    expect(h.grant).not.toHaveBeenCalledWith(org, 'warp:dispatch');
  });

  it('keeps denied assignment metadata hidden and supplies an existing fixing control', async () => {
    h.principal.mockRejectedValue(new ExternalMcpError(403, randomUUID(), 'service_not_allowed'));
    const rows = await listDiscoveryConnectorMetadata({
      ownerDid: org, caller: { actorDid: actor, actingAs: org },
    });
    expect(rows.find(row => row.provider === 'warp')).toMatchObject({
      ownerDid: org, usable: false, configurationStatus: 'not-disclosed', fix: { href: '/auth/agents', actingDid: org },
    });
    expect(h.access).toHaveBeenCalledTimes(1);
  });

  it('retains unknown HTTP adapters as unverified, not a fictional authorization', async () => {
    h.http.mockResolvedValue(undefined);
    const rows = await listDiscoveryConnectorMetadata(context);
    expect(rows.find(row => row.provider === 'typesafe')).toMatchObject({
      usable: null, authority: null, grantStatus: 'not-evaluated', fix: { href: '/auth/connectors' },
    });
  });

  it.each(['read', 'write', 'both', 'revoked', 'changed-binding', 'no-declared-method'])(
    'app-upstream projection uses the declared binding and %s scope gate', async mode => {
      const appDid = 'did:imajin:service-app';
      const upstream = {
        id: 'catalog', origin: 'https://api.example.test', credentialHeader: 'Authorization' as const,
        credentialPrefix: 'Bearer ' as const, paths: [{ path: '/items', methods: ['GET', 'POST'] as ('GET' | 'POST')[] }],
      };
      if (['write', 'no-declared-method'].includes(mode)) upstream.paths[0].methods = ['POST'];
      const scopes = ['write', 'both'].includes(mode)
        ? [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE] : [UPSTREAM_READ_SCOPE];
      h.app.mockResolvedValue({ upstreams: [upstream] });
      const binding = upstreamBinding(appDid, upstream);
      h.access.mockImplementation(async (_db, _caller, target) => {
        if (target.binding !== binding || mode === 'changed-binding' || mode === 'revoked') {
          throw new ExternalMcpError(403, randomUUID(), 'connection_not_loaded');
        }
        return { row: { ownerDid: actor, sealedKeyField: randomUUID() }, custodyId: randomUUID() };
      });
      const rows = await listDiscoveryConnectorMetadata({
        ...context, appDid, toolAuth: { scopes, serviceToken: true },
      });
      const upstreamRow = rows.find(row => row.provider === upstreamProvider(upstream));
      expect(upstreamRow?.usable).toBe(!['revoked', 'changed-binding', 'no-declared-method'].includes(mode));
      const expectedScopes = mode === 'write' ? [UPSTREAM_WRITE_SCOPE] : scopes;
      expect(upstreamRow?.authorizedScopes).toEqual(upstreamRow?.usable ? expectedScopes : []);
      expect(h.app).toHaveBeenCalledWith(expect.anything(), appDid, UPSTREAM_READ_SCOPE, true);
      expect(JSON.stringify(rows)).not.toContain(binding);
      expect(JSON.stringify(rows)).not.toContain(upstream.origin);
    },
  );

  it('does not let write scope alone bypass the HTTP upstream route read-scope gate', async () => {
    const rows = await listDiscoveryConnectorMetadata({
      ...context, appDid: 'did:imajin:app', toolAuth: { scopes: [UPSTREAM_WRITE_SCOPE], serviceToken: true },
    });
    expect(h.app).not.toHaveBeenCalled();
    expect(rows.some(row => row.provider.startsWith('app-upstream'))).toBe(false);
  });

  it('does not apply inferred acting selectors to an external service-token member connection', async () => {
    h.access.mockResolvedValue({ row: { ownerDid: actor }, custodyId: randomUUID() });
    const row = await discoveryExternalConnection({
      ownerDid: org, caller: { actorDid: actor, actingAs: org }, appDid: 'did:imajin:app',
      toolAuth: { scopes: [target.scope], serviceToken: true },
    }, target, 'mcp');
    expect(h.access.mock.calls[0][1]).toEqual({
      memberDid: actor, appDid: 'did:imajin:app', serviceToken: true,
    });
    expect(h.principal).not.toHaveBeenCalled();
    expect(row).toMatchObject({ ownerDid: actor, authority: 'own-key', usable: true });
  });

  it('does not expose an unapproved app catalogue or turn a live denial into endpoint failure', async () => {
    h.app.mockRejectedValue(new ExternalMcpError(403, randomUUID()));
    const rows = await listDiscoveryConnectorMetadata({
      ...context, appDid: 'did:imajin:app', toolAuth: { scopes: [UPSTREAM_READ_SCOPE], serviceToken: true },
    });
    expect(rows.find(row => row.provider === 'app-upstream')).toMatchObject({
      usable: false, grantStatus: 'denied', fix: { href: '/auth/connectors' },
    });
    expect(rows.some(row => row.provider.startsWith('app-upstream:'))).toBe(false);
  });

  it('propagates unexpected HTTP and app catalogue storage failures', async () => {
    h.http.mockRejectedValueOnce(new Error('HTTP store unavailable'));
    await expect(listDiscoveryConnectorMetadata(context)).rejects.toThrow('HTTP store unavailable');
    h.app.mockRejectedValue(new Error('App store unavailable'));
    await expect(listDiscoveryConnectorMetadata({
      ...context, appDid: 'did:imajin:app', toolAuth: { scopes: [UPSTREAM_READ_SCOPE], serviceToken: true },
    })).rejects.toThrow('App store unavailable');
  });

  it('fails closed on storage errors, not an invented empty state', async () => {
    h.registrations.mockRejectedValue(new Error('Unavailable'));
    await expect(listDiscoveryConnectorMetadata(context)).rejects.toThrow('Unavailable');
    h.access.mockRejectedValue(new Error('Unavailable'));
    await expect(discoveryExternalConnection(context, target, 'mcp')).rejects.toThrow('Unavailable');
  });
});

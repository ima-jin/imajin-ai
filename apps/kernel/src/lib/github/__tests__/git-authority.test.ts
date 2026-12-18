import { beforeEach, describe, expect, it, vi } from 'vitest';

const { verify, session, introspect, binding, select } = vi.hoisted(() => ({
  verify: vi.fn(), session: vi.fn(), introspect: vi.fn(), binding: vi.fn(), select: vi.fn(),
}));
const layers = vi.hoisted(() => vi.fn());
vi.mock('../agent-layers', () => ({ githubAgentLayers: layers }));
vi.mock('@/src/lib/auth/jwt', () => ({ verifyAppToken: verify, APP_TOKEN_DEFAULT_AUDIENCE: 'imajin:apps' }));
vi.mock('@imajin/auth', () => ({
  requireAuth: session,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: introspect }));
vi.mock('@/src/lib/mcp/agent-binding', () => ({ mcpOAuthContext: binding }));
vi.mock('@/src/lib/mcp/oauth-config', () => ({ getMcpResource: () => 'https://kernel.test/mcp' }));
vi.mock('@/src/db', () => {
  const where = () => {
    const promise = Promise.resolve(select());
    return Object.assign(promise, { limit: () => promise });
  };
  return {
    db: { select: () => ({ from: () => ({ where }) }) },
    attestations: { id: 'attestationId' },
    identities: { id: 'id', suspendedAt: 'suspendedAt' },
    delegationGrants: { delegatorDid: 'delegatorDid', agentDid: 'agentDid', status: 'status', expiresAt: 'expiresAt' },
  };
});
import { gitAuthority } from '../git-authority';

const agent = 'did:imajin:agent';
const owner = 'did:imajin:owner';
const other = 'did:imajin:other';
const payload = () => ({
  sub: owner, azp: agent, scope: 'github:read', aud: 'imajin:apps', attestationId: 'authorization',
});
const authorization = () => ({
  type: 'app.authorized', issuerDid: owner, subjectDid: agent,
  payload: { scopes: ['github:read'] }, revokedAt: null, expiresAt: null,
});
function req(headers: Record<string, string> = {}, bearer = true) {
  return new Request('https://kernel.test', { headers: { ...(bearer ? { Authorization: 'Bearer synthetic' } : {}), ...headers } });
}
function rows(owners = [owner], identity = { subtype: 'agent' }, auth = authorization()) {
  select.mockReset().mockReturnValueOnce([auth]).mockReturnValueOnce([identity])
    .mockReturnValue([...new Set(owners)].map(ownerDid => ({
      ownerDid, grantId: 'grant', audience: { type: 'dids', values: ['did:imajin:github-pat:writer'] },
    })));
}
beforeEach(() => {
  vi.resetAllMocks();
  layers.mockResolvedValue(null);
  verify.mockResolvedValue(payload());
  session.mockResolvedValue({ error: 'unauthenticated' });
  introspect.mockResolvedValue({ authorized: true, grantId: 'grant' });
  rows();
});

describe('git owner authority', () => {
  const githubGrant = { grantId: 'grant', ownerDid: owner, audienceDid: 'did:imajin:github-pat:writer' };
  it('uses only the minted grant even when another live grant is available', async () => {
    verify.mockResolvedValue({ ...payload(), githubGrant });
    select.mockReturnValue([
      { ownerDid: owner, grantId: 'grant', audience: { type: 'dids', values: [githubGrant.audienceDid] } },
      { ownerDid: other, grantId: 'other-grant', audience: { type: 'dids', values: ['did:imajin:github-pat:reader'] } },
    ]);
    expect(await gitAuthority(req())).toMatchObject({ ownerDid: owner, grantId: 'grant' });
    expect(introspect).toHaveBeenCalledTimes(1);
  });
  it.each([
    { 'X-Acting-For': other }, { 'X-Imajin-Grant-Id': 'other-grant' },
  ])('refuses overriding a minted selector %#', async headers => {
    verify.mockResolvedValue({ ...payload(), githubGrant });
    expect(await gitAuthority(req(headers))).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('refuses a credential changed since mint instead of falling through', async () => {
    verify.mockResolvedValue({ ...payload(), githubGrant: { ...githubGrant, audienceDid: 'did:imajin:github-pat:reader' } });
    expect(await gitAuthority(req())).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('refuses malformed signed grant claims', async () => {
    verify.mockResolvedValue({ ...payload(), githubGrant: { grantId: 'grant' } });
    expect(await gitAuthority(req())).toBe(401);
  });
  const org = 'did:imajin:org';
  function layerRows(employee = true, organization = true, orgConsent = false) {
    layers.mockResolvedValue({ employeeDid: owner, orgDid: org });
    rows([owner], { subtype: 'agent' }, orgConsent ? { ...authorization(), issuerDid: agent } : authorization());
    select.mockReturnValue([
      ...(employee ? [{ ownerDid: owner, grantId: 'employee',
        audience: { type: 'dids', values: ['did:imajin:github-connection:primary'] } }] : []),
      ...(organization ? [{ ownerDid: org, grantId: 'org',
        audience: { type: 'dids', values: ['did:imajin:github-installation:work'] } }] : []),
      { ownerDid: other, grantId: 'unrelated',
        audience: { type: 'dids', values: ['did:imajin:github-pat:writer'] } },
    ]);
  }
  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'selects only the bound employee and org, employee=%s org=%s', async (employee, organization) => {
      layerRows(employee, organization);
      const result = await gitAuthority(req());
      if (!employee && !organization) expect(result).toBe(403);
      else {
        expect(result).toMatchObject({
          ownerDid: employee ? owner : org,
          layer: employee ? 'employee-connection' : 'org-installation',
        });
        if (employee && organization) expect(result).toHaveProperty('fallback.ownerDid', org);
        else expect(result).not.toHaveProperty('fallback');
      }
      expect(introspect).not.toHaveBeenCalledWith(expect.objectContaining({ delegatorDid: other }));
    },
  );
  it.each(['employee', 'org'])('pins exactly the %s grant with no fallback', async grantId => {
    layerRows();
    const result = await gitAuthority(req({ 'X-Imajin-Grant-Id': grantId }));
    expect(result).toMatchObject({ grantId });
    expect(result).not.toHaveProperty('fallback');
  });
  it('lets a verified org consent reach its bound employee, but not an unrelated owner', async () => {
    verify.mockResolvedValue({ ...payload(), sub: agent, actingFor: org });
    layerRows(true, true, true);
    expect(await gitAuthority(req())).toMatchObject({ ownerDid: owner, fallback: { ownerDid: org } });
  });
  it('fails both layers after removal, pending binding, suspension or retirement', async () => {
    layers.mockResolvedValue(false);
    expect(await gitAuthority(req())).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('never borrows another grant after a pinned layer has been revoked', async () => {
    layerRows();
    introspect.mockResolvedValue({ authorized: false });
    expect(await gitAuthority(req({ 'X-Imajin-Grant-Id': 'employee' }))).toBe(403);
  });
  it('does not enable installation grants on an unbound agent', async () => {
    layerRows(false, true);
    layers.mockResolvedValue(null);
    expect(await gitAuthority(req({ 'X-Imajin-Grant-Id': 'org' }))).toBe(403);
  });
  it('does not silently ignore an empty grant pin', async () => {
    layerRows();
    expect(await gitAuthority(req({ 'X-Imajin-Grant-Id': '' }))).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('rejects a credential audience that conflicts with the signed connection pin', async () => {
    rows();
    select.mockReturnValue([{ ownerDid: owner, grantId: 'grant', connectionPins: { github: 'reader' },
      audience: { type: 'dids', values: ['did:imajin:github-pat:writer'] } }]);
    expect(await gitAuthority(req())).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('narrows same-owner PAT choices by grant ID and never accepts a caller-selected label', async () => {
    const candidates = ['writer', 'reader'].map(label => ({
      ownerDid: owner, grantId: `grant-${label}`,
      audience: { type: 'dids', values: [`did:imajin:github-pat:${label}`] },
    }));
    rows();
    select.mockReturnValue(candidates);
    expect(await gitAuthority(req())).toBe(409);
    rows();
    select.mockReturnValue(candidates);
    expect(await gitAuthority(req({ 'X-Imajin-Grant-Id': 'grant-reader', 'X-Pat-Label': 'writer' })))
      .toMatchObject({ patLabel: 'reader', grantId: 'grant-reader' });
    rows();
    select.mockReturnValue(candidates);
    expect(await gitAuthority(req({ 'X-Imajin-Grant-Id': 'foreign-grant' }))).toBe(403);
  });
  it.each([
    { type: 'all' },
    { type: 'dids', values: ['did:imajin:github-connector'] },
    { type: 'dids', values: ['did:imajin:github-pat:writer', 'did:imajin:github-pat:reader'] },
  ])('refuses an unbound or multiply-bound grant %# before introspection', async audience => {
    rows();
    select.mockReturnValue([{ ownerDid: owner, grantId: 'grant', audience }]);
    expect(await gitAuthority(req())).toBe(403);
    expect(introspect).not.toHaveBeenCalled();
  });
  function writeRows(owners = [owner]) {
    verify.mockResolvedValue({ ...payload(), scope: 'github:write' });
    rows(owners, { subtype: 'agent' }, { ...authorization(), payload: { scopes: ['github:write'] } });
  }
  it('binds either GitHub capability to exactly one labelled PAT, not repository permissions', async () => {
    writeRows();
    expect(await gitAuthority(req())).toMatchObject({ grantId: 'grant', patLabel: 'writer' });
    expect(introspect).toHaveBeenCalledWith({
      agentDid: agent, delegatorDid: owner, capability: 'github:write',
      targetDid: 'did:imajin:github-pat:writer', grantId: 'grant',
    });
  });
  it('rechecks the bound grant after capability revocation', async () => {
    writeRows();
    expect(await gitAuthority(req())).toMatchObject({ grantId: 'grant', patLabel: 'writer' });
    writeRows();
    introspect.mockResolvedValue({ authorized: false });
    expect(await gitAuthority(req())).toBe(403);
  });
  it('requires intersecting JWT/consent scopes but does not interpret PAT permissions', async () => {
    verify.mockResolvedValue({ ...payload(), scope: 'github:write' });
    rows();
    expect(await gitAuthority(req())).toBe(401);
    expect(introspect).not.toHaveBeenCalled();
  });
  it.each([undefined, 'did:imajin:org'])('retains verified direct-human write ownership in context %s', async actingAs => {
    session.mockResolvedValue({ identity: { id: owner, subtype: 'human', actingAs } });
    expect(await gitAuthority(req({}, false))).toEqual({
      actorDid: owner, ownerDid: actingAs ?? owner,
    });
  });
  it('resolves the unique live scoped grant, never the JWT app registrant', async () => {
    expect(await gitAuthority(req())).toEqual({ actorDid: agent, ownerDid: owner, grantId: 'grant', patLabel: 'writer' });
    expect(introspect).toHaveBeenCalledWith(expect.objectContaining({
      agentDid: agent, delegatorDid: owner, capability: 'github:read',
    }));
  });
  it('rechecks each request, so whole-grant/capability revoke, expiry and audience denial take effect', async () => {
    expect(await gitAuthority(req())).toMatchObject({ ownerDid: owner });
    rows();
    introspect.mockResolvedValue({ authorized: false });
    expect(await gitAuthority(req())).toBe(403);
  });
  it('denies an agent with no grants, even if it owns a connector', async () => {
    rows([]);
    expect(await gitAuthority(req())).toBe(403);
  });
  it('requires X-Acting-For with multiple distinct granting owners, deduplicating grants', async () => {
    rows([owner, owner, other]);
    expect(await gitAuthority(req())).toBe(409);
    rows([owner, other]);
    expect(await gitAuthority(req({ 'X-Acting-For': other }))).toMatchObject({ actorDid: agent, ownerDid: other });
    rows([owner, other]);
    expect(await gitAuthority(req({ 'X-Acting-For': 'did:imajin:stranger' }))).toBe(403);
  });
  it('cannot override a consent-bound owner or select another owner grant', async () => {
    verify.mockResolvedValue({ ...payload(), sub: agent, actingFor: owner });
    rows([owner], { subtype: 'agent' }, { ...authorization(), issuerDid: agent });
    expect(await gitAuthority(req({ 'X-Acting-For': other }))).toBe(403);
    rows([owner, other], { subtype: 'agent' }, { ...authorization(), issuerDid: agent });
    expect(await gitAuthority(req())).toMatchObject({ ownerDid: owner, patLabel: 'writer' });
    expect(binding).toHaveBeenCalled();
  });
  it('does not fall back to a human cookie on an invalid bearer', async () => {
    verify.mockResolvedValue(null);
    expect(await gitAuthority(req())).toBe(401);
    expect(session).not.toHaveBeenCalled();
  });
  it.each([
    { isServiceToken: true }, { sub: '' }, { aud: 'https://unrelated.test' }, { scope: 'media:read' },
  ])('refuses invalid credential ceiling %#', async patch => {
    verify.mockResolvedValue({ ...payload(), ...patch });
    expect(await gitAuthority(req())).toBe(401);
    expect(introspect).not.toHaveBeenCalled();
  });
  it.each([
    { revokedAt: new Date() }, { expiresAt: new Date(0) }, { issuerDid: other },
    { subjectDid: other }, { type: 'unrelated' }, { payload: { scopes: ['github:write'] } },
  ])('refuses stale or mismatched app authorization %#', async patch => {
    rows([owner], { subtype: 'agent' }, { ...authorization(), ...patch });
    expect(await gitAuthority(req())).toBe(401);
    expect(introspect).not.toHaveBeenCalled();
  });
  it('refuses an agent x-acting-as header rather than treating it as the owner', async () => {
    expect(await gitAuthority(req({ 'x-acting-as': owner }))).toBe(401);
  });
  it.each([undefined, 'did:imajin:org'])('uses verified acting identity for direct human context %s', async actingAs => {
    session.mockResolvedValue({ identity: { id: owner, subtype: 'human', actingAs } });
    expect(await gitAuthority(req({}, false))).toEqual({ actorDid: owner, ownerDid: actingAs ?? owner });
    expect(session).toHaveBeenCalledWith(expect.any(Request), { service: 'github', allowMemberActAs: true });
    expect(introspect).not.toHaveBeenCalled();
  });
  it('never treats agent session delegation or a missing human subtype as a direct owner', async () => {
    session.mockResolvedValue({ identity: { id: agent, subtype: 'agent', actingFor: owner } });
    expect(await gitAuthority(req({}, false))).toBe(401);
  });
});

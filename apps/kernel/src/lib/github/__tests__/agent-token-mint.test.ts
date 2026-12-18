import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ select: vi.fn(), introspect: vi.fn(), layers: vi.fn() }));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: h.select }) }) }) },
  identities: { id: 'id' }, delegationGrants: { id: 'id' },
}));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: h.introspect }));
vi.mock('../agent-layers', () => ({ githubAgentLayers: h.layers }));
import { githubMintAuthority, githubMintChallenge } from '../agent-token-mint';
import { isGithubTokenBinding } from '../connection-binding';

const agent = 'did:imajin:agent';
const owner = 'did:imajin:employee';
const org = 'did:imajin:org';
const selection = { grantId: 'grant', ownerDid: owner, audienceDid: 'did:imajin:github-connection:primary' };
const consent = () => ({
  issuerDid: agent, subjectDid: agent, type: 'app.authorized',
  revokedAt: null, expiresAt: null, payload: { scopes: ['github:read', 'github:write'] },
});
const grant = () => ({
  id: 'grant', agentDid: agent, delegatorDid: owner, status: 'active', revokedAt: null,
  expiresAt: new Date(Date.now() + 300_000),
  audience: { type: 'dids', values: [selection.audienceDid] }, connectionPins: { github: 'primary' },
});
const input = () => ({ appDid: agent, scopes: ['github:read'], github: selection, authorization: consent() });
function rows(change = {}, identity = { subtype: 'agent', suspendedAt: null }) {
  h.select.mockReset().mockResolvedValueOnce([identity]).mockResolvedValueOnce([{ ...grant(), ...change }]);
}
beforeEach(() => {
  vi.resetAllMocks();
  rows();
  h.introspect.mockResolvedValue({ authorized: true });
  h.layers.mockResolvedValue(null);
});

describe('live GitHub mint ceiling', () => {
  it('omits implicit agent GitHub scopes without requiring a selection', async () => {
    expect(await githubMintAuthority({ ...input(), github: undefined, implicit: true }))
      .toEqual({ expiresIn: 600, omitGithub: true });
    expect(h.introspect).not.toHaveBeenCalled();
  });
  it('preserves non-agent app consent behavior without a GitHub agent selection', async () => {
    rows({}, { subtype: 'app', suspendedAt: null });
    expect(await githubMintAuthority({ ...input(), github: undefined })).toEqual({ expiresIn: 600 });
    rows({}, { subtype: 'human', suspendedAt: null });
    expect(await githubMintAuthority(input())).toEqual({ error: 'github_agent_required', status: 403 });
  });
  it.each(['github:read', 'github:write'])('mints only requested %s bounded by live consent and the exact grant', async scope => {
    const result = await githubMintAuthority({ ...input(), scopes: [scope] });
    expect(result).toMatchObject({ githubGrant: selection });
    expect(result).not.toHaveProperty('error');
    expect(result.expiresIn).toBeGreaterThan(295);
    expect(result.expiresIn).toBeLessThanOrEqual(300);
    expect(h.introspect).toHaveBeenCalledWith({
      agentDid: agent, delegatorDid: owner, grantId: 'grant', capability: scope, targetDid: selection.audienceDid,
    });
  });
  it.each([
    [{ agentDid: 'foreign' }, 'github_grant_missing'],
    [{ status: 'revoked' }, 'github_grant_revoked'],
    [{ revokedAt: new Date() }, 'github_grant_revoked'],
    [{ expiresAt: new Date(0) }, 'github_grant_expired'],
    [{ status: 'expired' }, 'github_grant_expired'],
    [{ delegatorDid: 'foreign' }, 'github_owner_mismatch'],
    [{ audience: { type: 'all' } }, 'github_audience_mismatch'],
    [{ audience: { type: 'dids', values: ['unrelated'] } }, 'github_audience_mismatch'],
    [{ audience: { type: 'dids', values: [selection.audienceDid, 'other'] } }, 'github_audience_mismatch'],
    [{ connectionPins: { github: 'wrong' } }, 'github_pin_mismatch'],
  ])('refuses a changed grant with %s', async (change, error) => {
    rows(change);
    expect(await githubMintAuthority(input())).toEqual({ error, status: 403 });
    expect(h.introspect).not.toHaveBeenCalled();
  });
  it('distinguishes a missing grant without revealing values', async () => {
    h.select.mockReset().mockResolvedValueOnce([{ subtype: 'agent' }]).mockResolvedValueOnce([]);
    expect(await githubMintAuthority(input())).toEqual({ error: 'github_grant_missing', status: 403 });
  });
  it.each([
    [{ issuerDid: owner }, 'github_consent_owner_mismatch'],
    [{ subjectDid: owner }, 'github_consent_owner_mismatch'],
    [{ revokedAt: new Date() }, 'github_consent_revoked'],
    [{ expiresAt: new Date(0) }, 'github_consent_expired'],
    [{ payload: { scopes: ['infer:completions'] } }, 'github_consent_narrowed'],
    [{ payload: null }, 'github_consent_narrowed'],
  ])('refuses stale/narrowed consent with %s', async (change, error) => {
    expect(await githubMintAuthority({ ...input(), authorization: { ...consent(), ...change } }))
      .toEqual({ error, status: 403 });
    expect(h.introspect).not.toHaveBeenCalled();
  });
  it('refuses a removed capability through canonical live introspection', async () => {
    h.introspect.mockResolvedValue({ authorized: false, reason: 'private upstream detail' });
    expect(await githubMintAuthority(input())).toEqual({ error: 'github_capability_denied', status: 403 });
  });
  it('fails closed on storage failures without treating them as permission', async () => {
    h.introspect.mockRejectedValue(new Error('storage unavailable'));
    await expect(githubMintAuthority(input())).rejects.toThrow('storage unavailable');
  });
  it.each([false, true])('supports bound employee and org installation, installation=%s', async installation => {
    h.layers.mockResolvedValue({ employeeDid: owner, orgDid: org });
    const github = installation
      ? { ...selection, ownerDid: org, audienceDid: 'did:imajin:github-installation:work' } : selection;
    rows({ delegatorDid: github.ownerDid, audience: { type: 'dids', values: [github.audienceDid] },
      connectionPins: { github: installation ? 'work' : 'primary' } });
    expect(await githubMintAuthority({ ...input(), github })).toMatchObject({ githubGrant: github });
  });
  it('does not grant a personal agent installation authority', async () => {
    const github = { ...selection, audienceDid: 'did:imajin:github-installation:work' };
    rows({ audience: { type: 'dids', values: [github.audienceDid] }, connectionPins: null });
    expect(await githubMintAuthority({ ...input(), github })).toEqual({ error: 'github_owner_mismatch', status: 403 });
  });
  it('never mints write authority from an organization installation', async () => {
    const github = { ...selection, ownerDid: org, audienceDid: 'did:imajin:github-installation:work' };
    rows({ delegatorDid: org, audience: { type: 'dids', values: [github.audienceDid] }, connectionPins: null });
    h.layers.mockResolvedValue({ employeeDid: owner, orgDid: org });
    expect(await githubMintAuthority({ ...input(), scopes: ['github:write'], github }))
      .toEqual({ error: 'github_installation_read_only', status: 403 });
  });
  it.each([false, { employeeDid: 'foreign', orgDid: org }])('refuses inactive or unrelated employee binding', async layers => {
    h.layers.mockResolvedValue(layers);
    expect(await githubMintAuthority(input())).toMatchObject({ error: layers ? 'github_owner_mismatch' : 'github_agent_binding_inactive' });
  });
  it('caps TTL to live consent expiry', async () => {
    const result = await githubMintAuthority({ ...input(), authorization: { ...consent(), expiresAt: new Date(Date.now() + 30_000) } });
    expect(result.expiresIn).toBeGreaterThan(25);
    expect(result.expiresIn).toBeLessThanOrEqual(30);
  });
  it('requires a selector, active agent, and default token audience', async () => {
    expect(await githubMintAuthority({ ...input(), github: undefined })).toMatchObject({ error: 'github_selection_required' });
    rows({}, { subtype: 'agent', suspendedAt: new Date() } as never);
    expect(await githubMintAuthority(input())).toMatchObject({ error: 'github_agent_inactive' });
    rows();
    expect(await githubMintAuthority({ ...input(), aud: 'foreign' })).toMatchObject({ error: 'github_token_audience_mismatch' });
  });
});

describe('signed GitHub selection contract', () => {
  it.each([null, [], {}, { ...selection, extra: true }, { ...selection, grantId: '' },
    { ...selection, ownerDid: 1 }, { ...selection, audienceDid: 'a'.repeat(257) }])('rejects malformed selectors %#', value => {
    expect(isGithubTokenBinding(value)).toBe(false);
  });
  it('binds every mutable selector and scope without delimiter ambiguity', () => {
    const base = { appDid: agent, selector: agent, nonce: 'nonce', timestamp: 'time', scope: 'github:read', github: selection };
    const challenge = githubMintChallenge(base);
    for (const key of ['grantId', 'ownerDid', 'audienceDid'] as const) {
      expect(githubMintChallenge({ ...base, github: { ...selection, [key]: 'changed' } })).not.toBe(challenge);
    }
    expect(githubMintChallenge({ ...base, scope: 'github:write' })).not.toBe(challenge);
    expect(githubMintChallenge({ ...base, aud: 'other' })).not.toBe(challenge);
  });
});

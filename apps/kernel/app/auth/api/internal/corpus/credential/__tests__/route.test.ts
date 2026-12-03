import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'node:crypto';
import { POST } from '../route';

const { internal, auth, owner, grant, credential } = vi.hoisted(() => ({
  internal: vi.fn(), auth: vi.fn(), owner: vi.fn(), grant: vi.fn(), credential: vi.fn(),
}));
vi.mock('@/src/lib/auth/require-internal-api-key', () => ({ requireInternalApiKey: internal }));
vi.mock('@imajin/auth', () => ({
  requireAuth: auth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
  resolveComposedBy: (identity: { composedBy?: string }) => identity.composedBy,
}));
vi.mock('@/src/lib/kernel/corpus-owner', () => ({ resolveCorpusDid: owner, authorizeCorpusOwner: grant }));
vi.mock('@/src/lib/github/corpus-credential', () => ({ resolveCorpusGitHubCredential: credential }));
const body = { source: 'github:ima-jin/imajin-ai', ownerDid: 'did:imajin:org', credentialRef: 'github:work' };
const req = (value: unknown = body) => new NextRequest('http://localhost/auth/api/internal/corpus/credential', {
  method: 'POST', body: JSON.stringify(value), headers: {
    'X-Corpus-Service-Token': `Bearer ${randomBytes(24).toString('hex')}`,
    Cookie: 'must-not-forward', 'X-Acting-As': body.ownerDid, 'X-Acting-For': body.ownerDid,
  },
});
beforeEach(() => {
  vi.clearAllMocks();
  internal.mockResolvedValue(null);
  auth.mockResolvedValue({ identity: { id: 'did:imajin:corpus' } });
  owner.mockResolvedValue(body.ownerDid);
  grant.mockResolvedValue(true);
  credential.mockResolvedValue(randomBytes(32).toString('hex'));
});
describe('background credential bridge', () => {
  it('requires the internal key before service authentication or vault access', async () => {
    internal.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    expect((await POST(req())).status).toBe(401);
    expect(auth).not.toHaveBeenCalled();
    expect(credential).not.toHaveBeenCalled();
  });
  it('requires independent service authentication', async () => {
    auth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
    expect((await POST(req())).status).toBe(401);
    expect(credential).not.toHaveBeenCalled();
  });
  it('checks registry ownership and live service grant before connector resolution', async () => {
    const response = await POST(req());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(grant).toHaveBeenCalledWith('did:imajin:corpus', body.ownerDid, 'corpus:write');
    expect(credential).toHaveBeenCalledWith(body.ownerDid, body.source, body.credentialRef);
    const authenticatedRequest = auth.mock.calls[0][0] as NextRequest;
    expect(authenticatedRequest.headers.get('cookie')).toBeNull();
    expect(authenticatedRequest.headers.get('x-acting-as')).toBeNull();
    expect(authenticatedRequest.headers.get('x-acting-for')).toBeNull();
  });
  it('authorizes a jailed workspace without fetching any GitHub credential', async () => {
    const response = await POST(req({ source: 'local:workspace', ownerDid: body.ownerDid }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(credential).not.toHaveBeenCalled();
  });
  it.each(['mismatch', 'revoked'])('refuses %s authority', async failure => {
    if (failure === 'mismatch') owner.mockResolvedValue('did:imajin:other');
    else grant.mockResolvedValue(false);
    expect((await POST(req())).status).toBe(403);
    expect(credential).not.toHaveBeenCalled();
  });
  it('never falls back to a personal connector or discloses provider errors', async () => {
    credential.mockRejectedValue(new Error('provider credential bytes'));
    const response = await POST(req());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Corpus GitHub credential unavailable' });
    expect(credential).toHaveBeenCalledTimes(1);
  });
  it.each([null, {}, { ...body, source: 'github:wrong' }, { ...body, ownerDid: 4 }, { ...body, credentialRef: 'not-a-slot' },
    { ...body, token: 'forbidden' }])('rejects malformed references %j', async value => {
    expect((await POST(req(value))).status).toBe(400);
    expect(credential).not.toHaveBeenCalled();
  });
  it('rejects malformed JSON', async () => {
    expect((await POST(new NextRequest('http://localhost', { method: 'POST', body: '{' }))).status).toBe(400);
  });
});

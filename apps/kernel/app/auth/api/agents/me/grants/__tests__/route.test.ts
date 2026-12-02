import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  app: vi.fn(), auth: vi.fn(), list: vi.fn(), identity: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({ requireAppAuth: mocks.app, requireAuth: mocks.auth }));
vi.mock('@/src/lib/auth/grants', () => ({ listGrantsForAgent: mocks.list }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: vi.fn() }));
vi.mock('@/src/db', () => ({
  identities: { id: 'id', subtype: 'subtype', suspendedAt: 'suspendedAt' },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.identity }) }) }) },
}));
import { GET, dynamic } from '../route';
import { listApiSpecs } from '@/src/lib/kernel/api-specs';
import { GET as authSpec } from '@/app/auth/api/spec/route';

const AGENT = 'did:imajin:agent';
const URL = 'http://localhost:3000/auth/api/agents/me/grants';
const request = (query = '', headers: Record<string, string> = {}) => new NextRequest(`${URL}${query}`, { headers });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.app.mockResolvedValue({ appAuth: { userDid: AGENT, appDid: AGENT } });
  mocks.auth.mockResolvedValue({ identity: { id: AGENT } });
  mocks.identity.mockResolvedValue([{ id: AGENT, subtype: 'agent' }]);
  mocks.list.mockResolvedValue([]);
});

describe('GET my grants', () => {
  it('uses the verified agent, not principal or query selectors, and prevents cached revocation results', async () => {
    const res = await GET(request('?agentDid=did:imajin:other', {
      authorization: 'Bearer fixture', 'x-acting-as': 'did:imajin:org', 'x-acting-for': 'did:imajin:human',
    }));
    expect(await res.json()).toEqual({ agentDid: AGENT, grants: [] });
    expect(mocks.list).toHaveBeenCalledWith(AGENT, false);
    const authenticated = mocks.app.mock.calls[0][0] as Request;
    expect(authenticated.headers.has('x-acting-as')).toBe(false);
    expect(authenticated.headers.has('x-acting-for')).toBe(false);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(dynamic).toBe('force-dynamic');
  });

  it('explicitly opts into flagged history', async () => {
    expect((await GET(request('?include=expired', { authorization: 'Bearer fixture' }))).status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith(AGENT, true);
  });

  it.each(['', 'revoked', 'all', 'expired&include=expired'])('rejects invalid include=%s', async value => {
    expect((await GET(request(`?include=${value}`))).status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each([undefined, 'did:imajin:org'])('refuses a non-agent human session in context %s', async actingAs => {
    mocks.auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human', actingAs } });
    mocks.identity.mockResolvedValue([{ id: 'did:imajin:human', subtype: 'human' }]);
    const res = await GET(request('', { cookie: 'imajin_session=fixture; x-acting-as=did:imajin:org' }));
    expect(res.status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.auth.mock.calls[0][0].headers.get('cookie')).toBe('imajin_session=fixture');
  });

  it.each([
    { appDid: 'did:imajin:app', userDid: 'did:imajin:human' },
    { appDid: AGENT, userDid: AGENT, isServiceToken: true },
    { appDid: AGENT, userDid: '' },
  ])('refuses borrowed or service subjects %j', async appAuth => {
    mocks.app.mockResolvedValue({ appAuth });
    expect((await GET(request('', { authorization: 'Bearer fixture' }))).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each([
    { rows: [] }, { rows: [{ id: AGENT, subtype: 'human' }] }, { rows: [{ id: AGENT, subtype: 'device' }] },
  ])(
    'refuses missing, suspended (not selected), or non-agent identities $rows', async ({ rows }) => {
      mocks.identity.mockResolvedValue(rows);
      expect((await GET(request('', { authorization: 'Bearer fixture' }))).status).toBe(403);
      expect(mocks.list).not.toHaveBeenCalled();
    },
  );

  it('accepts an agent identity bearer through canonical legacy authentication', async () => {
    mocks.app.mockResolvedValue({ error: 'Not app token', status: 401, notAppToken: true });
    expect((await GET(request('', { authorization: 'Bearer fixture', cookie: 'imajin_session=human' }))).status).toBe(200);
    expect(mocks.auth.mock.calls[0][0].headers.has('cookie')).toBe(false);
    expect(mocks.list).toHaveBeenCalledWith(AGENT, false);
  });

  it.each([401, 403, 503])('never falls back from an app refusal %s to a session', async status => {
    mocks.app.mockResolvedValue({ error: 'Denied', status });
    expect((await GET(request('', { authorization: 'Bearer fixture', cookie: 'imajin_session=human' }))).status).toBe(status);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('refuses unauthenticated callers', async () => {
    mocks.auth.mockResolvedValue({ error: 'Not authenticated', status: 401 });
    expect((await GET(request())).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each(['identity', 'list'])('sanitizes %s storage errors', async key => {
    mocks[key as 'identity' | 'list'].mockRejectedValue(new Error('private storage detail'));
    const res = await GET(request('', { authorization: 'Bearer fixture' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Agent grants unavailable' });
  });

  it('returns a fresh response on each call', async () => {
    mocks.list.mockResolvedValueOnce([{ grantId: 'grant_corpus' }]).mockResolvedValueOnce([]);
    const req = () => request('', { authorization: 'Bearer fixture' });
    expect((await (await GET(req())).json()).grants).toEqual([{ grantId: 'grant_corpus' }]);
    expect((await (await GET(req())).json()).grants).toEqual([]);
  });

  it('is discoverable and served through the real auth spec handler', async () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(resolve('apps/kernel'));
    try {
      expect(listApiSpecs().find(spec => spec.service === 'auth')?.paths).toContain('/api/agents/me/grants');
      const served = parse(await (await authSpec()).text());
      expect(served.paths['/api/agents/me/grants'].get.operationId).toBe('listMyAgentGrants');
    } finally {
      cwd.mockRestore();
    }
  });

  it('publishes the stable route and response contract in the auth spec and agent guides', () => {
    const spec = parse(readFileSync(resolve('apps/kernel/api-spec/auth.yaml'), 'utf8'));
    const operation = spec.paths['/api/agents/me/grants'].get;
    expect(operation.operationId).toBe('listMyAgentGrants');
    expect(operation.parameters[0].schema.enum).toEqual(['expired']);
    expect(spec.components.schemas.AgentGrant.required).toEqual([
      'grantId', 'agentDid', 'delegatorDid', 'onBehalfOf', 'capabilities', 'audience',
      'issuedAt', 'expiresAt', 'status', 'revokedAt', 'renewable',
    ]);
    for (const file of ['llms.txt', 'llms-full.txt']) {
      expect(readFileSync(resolve('apps/kernel/public', file), 'utf8')).toContain('/auth/api/agents/me/grants');
    }
  });
});

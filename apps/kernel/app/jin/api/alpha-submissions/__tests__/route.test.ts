import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), operator: vi.fn(), list: vi.fn(), triage: vi.fn() }));
vi.mock('@imajin/auth', () => ({ requireAuth: mocks.auth }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn() }));
vi.mock('@/src/lib/notify/operator-approvals', async original => ({
  ...await original<typeof import('@/src/lib/notify/operator-approvals')>(), getOperatorDid: mocks.operator,
}));
vi.mock('@/src/lib/alpha/store', () => ({ listAlphaSubmissions: mocks.list, triageAlphaSubmissions: mocks.triage }));
import * as route from '../route';
const req = (query = '') => new NextRequest(`http://localhost/jin/api/alpha-submissions${query}`);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ identity: { id: 'operator' } });
  mocks.operator.mockResolvedValue('operator');
  mocks.list.mockResolvedValue({ submissions: [], hasMore: false });
});

describe('alpha triage operator mutations', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const mutation = (method: string, body: unknown = { ids: [id] }, headers = {}) =>
    new NextRequest('http://localhost/jin/api/alpha-submissions', {
      method, headers: { 'Content-Type': 'application/json', origin: 'http://localhost', ...headers }, body: JSON.stringify(body),
    });
  for (const [method, handler, action] of [['PATCH', route.PATCH, 'mark_spam'], ['DELETE', route.DELETE, 'delete']] as const) {
    it(`${method} requires sign-in before looking up operator or touching rows`, async () => {
      mocks.auth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
      expect((await handler(mutation(method))).status).toBe(401);
      expect(mocks.triage).not.toHaveBeenCalled();
      expect(mocks.operator).not.toHaveBeenCalled();
    });
    it.each([
      { id: 'other' }, { id: 'agent', actingFor: 'operator' },
      { id: 'operator', actingFor: 'other' }, { id: 'operator', actingAs: 'org', actingAsRole: 'owner' },
      { id: 'other', actingAs: 'operator', actingAsRole: 'admin' },
    ])(`${method} refuses non-personal-operator context %j with 403`, async identity => {
      mocks.auth.mockResolvedValue({ identity });
      expect((await handler(mutation(method))).status).toBe(403);
      expect(mocks.triage).not.toHaveBeenCalled();
    });
    it(`${method} fails closed without an operator`, async () => {
      mocks.operator.mockResolvedValue(null);
      expect((await handler(mutation(method))).status).toBe(403);
      expect(mocks.triage).not.toHaveBeenCalled();
    });
    it(`${method} deduplicates IDs and records the direct operator`, async () => {
      mocks.triage.mockResolvedValue(1);
      const response = await handler(mutation(method, { ids: [id, id] }));
      expect(await response.json()).toEqual({ affected: 1 });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mocks.triage).toHaveBeenCalledWith([id], action, 'operator');
    });
    it.each([{}, null, { ids: [] }, { ids: ['not-a-uuid'] }, { ids: [12] }, { ids: Array(51).fill(id) }, { ids: [id], extra: true }])(
      `${method} rejects invalid batch %j`, async body => {
        expect((await handler(mutation(method, body))).status).toBe(400);
        expect(mocks.triage).not.toHaveBeenCalled();
      },
    );
    it(`${method} rejects cross-origin and non-JSON mutations`, async () => {
      expect((await handler(mutation(method, { ids: [id] }, { origin: 'https://attacker.invalid' }))).status).toBe(403);
      expect((await handler(mutation(method, { ids: [id] }, { 'Content-Type': 'text/plain' }))).status).toBe(403);
      expect(mocks.triage).not.toHaveBeenCalled();
    });
    it(`${method} bounds malformed and oversized bodies`, async () => {
      for (const body of ['{', JSON.stringify({ ids: [id], junk: 'x'.repeat(17000) })]) {
        expect((await handler(new NextRequest('http://localhost/jin/api/alpha-submissions', {
          method, headers: { 'Content-Type': 'application/json' }, body,
        }))).status).toBe(400);
      }
    });
    it(`${method} does not leak database or audit failures`, async () => {
      mocks.triage.mockRejectedValue(new Error('private details'));
      const response = await handler(mutation(method));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('private details');
    });
  }
  it('passes the explicit spam filter and rejects ambiguous values', async () => {
    expect((await route.GET(req('?showSpam=true'))).status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith(undefined, 0, true);
    expect((await route.GET(req('?showSpam=anything'))).status).toBe(400);
  });
});
describe('private alpha read', () => {
  it('requires sign-in before reading configuration or submissions', async () => {
    mocks.auth.mockResolvedValue({ error: 'Unauthorized', status: 401 });
    expect((await route.GET(req())).status).toBe(401);
    expect(mocks.operator).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it.each([
    { id: 'other' },
    { id: 'agent', actingFor: 'operator' },
    { id: 'operator', actingFor: 'other' },
    { id: 'operator', actingAs: 'org', actingAsRole: 'owner' },
    { id: 'other', actingAs: 'operator', actingAsRole: 'admin' },
  ])('returns 403 without leaking submissions for %j', async identity => {
    mocks.auth.mockResolvedValue({ identity });
    expect((await route.GET(req())).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it('fails closed without a configured operator', async () => {
    mocks.operator.mockResolvedValue(null);
    expect((await route.GET(req())).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it.each(['tester', 'integrator', 'partner', 'demo'])('reads %s for the personal operator with no caching', async intent => {
    const response = await route.GET(req(`?intent=${intent}&offset=50`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.list).toHaveBeenCalledWith(intent, 50, false);
  });
  it('lists all by default without suspected spam', async () => {
    expect(await (await route.GET(req())).json()).toEqual({ submissions: [], hasMore: false });
    expect(mocks.list).toHaveBeenCalledWith(undefined, 0, false);
    for (const method of ['POST', 'PUT']) expect(route).not.toHaveProperty(method);
  });
  it.each(['?intent=unknown', '?intent=', '?offset=-1', '?offset=NaN', '?offset=1.5', '?offset=1e2', '?offset=1000000000'])(
    'rejects invalid filter/pagination %s', async query => {
      expect((await route.GET(req(query))).status).toBe(400);
      expect(mocks.list).not.toHaveBeenCalled();
    },
  );
  it('returns a generic unavailable response, not a database exception', async () => {
    mocks.list.mockRejectedValue(new Error('private contact data'));
    const response = await route.GET(req());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private contact data');
  });
});

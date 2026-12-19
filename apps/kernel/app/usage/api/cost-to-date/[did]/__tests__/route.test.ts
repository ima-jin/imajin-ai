import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ allowed: vi.fn(), read: vi.fn(), error: vi.fn() }));
vi.mock('@/src/lib/usage/cost-publication', () => ({ coverageAllowsPublication: mocks.allowed }));
vi.mock('@/src/lib/usage/cost-to-date', () => ({ readCostToDate: mocks.read }));
vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => ({ 'Access-Control-Allow-Origin': '*' }),
  corsOptions: () => new Response(null, { status: 204 }),
}));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: mocks.error }) }));
import { GET, OPTIONS } from '../route';

const DID = 'did:imajin:public-org';
const params = (did = DID) => ({ params: Promise.resolve({ did }) });
const request = (headers: Record<string, string> = {}) =>
  new NextRequest(`https://kernel.test/usage/api/cost-to-date/${DID}`, { headers });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowed.mockReturnValue(true);
  mocks.read.mockResolvedValue({ type: 'usage.cost-to-date', payload: { incurred: { total: 5 } }, signature: 'signed' });
});

describe('public cumulative cost route', () => {
  it.each([{}, { cookie: 'personal-session' }, { cookie: 'personal-session', 'x-acting-as': DID }])(
    'is public and independent of personal/org acting context %j', async headers => {
      const response = await GET(request(headers), params());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(await mocks.read.mock.results[0].value);
      expect(mocks.read).toHaveBeenCalledWith(DID);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    },
  );
  it.each([{}, { 'x-acting-as': DID }, { authorization: 'Bearer untrusted' }])(
    'cannot bypass disabled/unaudited publication through identity headers %j', async headers => {
      mocks.allowed.mockReturnValue(false);
      const response = await GET(request(headers), params('did:imajin:private'));
      expect(response.status).toBe(404);
      expect(mocks.read).not.toHaveBeenCalled();
    },
  );
  it.each(['', 'not-a-did', 'did:imajin:a/b', 'did:imajin:' + 'a'.repeat(129), '%invalid'])(
    'refuses malformed DID %s before reads', async did => {
      expect((await GET(request(), params(did))).status).toBe(400);
      expect(mocks.read).not.toHaveBeenCalled();
      expect(mocks.allowed).not.toHaveBeenCalled();
    },
  );
  it('does not call an absent chain zero cost', async () => {
    mocks.read.mockResolvedValueOnce(null);
    expect((await GET(request(), params())).status).toBe(404);
  });
  it('never returns unsigned success or leaks database/signing errors', async () => {
    mocks.read.mockRejectedValueOnce(new Error('private connection detail'));
    const response = await GET(request(), params());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private');
    expect(mocks.error).toHaveBeenCalledWith({}, 'Public cost projection unavailable');
  });
  it('supports CORS preflight', () => {
    expect(OPTIONS(request()).status).toBe(204);
  });
});

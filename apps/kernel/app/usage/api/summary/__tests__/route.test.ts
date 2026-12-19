import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  resolveEffectiveDid: vi.fn(),
  readUsageSummary: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@imajin/auth', () => ({
  resolveEffectiveDid: mocks.resolveEffectiveDid,
}));

vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: mocks.logError, info: vi.fn(), warn: vi.fn() }) }));

vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => ({ 'Access-Control-Allow-Origin': 'https://example.test' }),
  corsOptions: () => new Response(null, { status: 204 }),
}));

vi.mock('@/src/lib/usage/summary', () => ({ readUsageSummary: mocks.readUsageSummary }));

import { GET, OPTIONS } from '../route';

const OWNER_DID = 'did:imajin:owner';
const AGENT_DID = 'did:imajin:agent';

function makeReq(url: string): NextRequest {
  return new NextRequest(url);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveEffectiveDid.mockResolvedValue({ ok: true, effectiveDid: OWNER_DID, via: 'session' });
  mocks.readUsageSummary.mockResolvedValue({
    did: OWNER_DID,
    window: '2026-08',
    incurred: { total: 0, byProvider: {} },
    billed: { total: 0, byVendor: {}, bySource: {} },
    drift: 0,
    rollup: null,
    currency: 'USD',
  });

});

describe('GET /usage/api/summary', () => {
  it.each(['did:imajin:business', 'did:imajin:gx10-compute'])('reads quantities only for effective org/service identity %s', async (effectiveDid) => {
    mocks.resolveEffectiveDid.mockResolvedValueOnce({ ok: true, effectiveDid });
    const response = await GET(makeReq('https://kernel.test/usage/api/summary?window=2026-12-18..2026-12-18'));
    expect(response.status).toBe(200);
    expect(mocks.resolveEffectiveDid).toHaveBeenCalledWith(expect.anything(), {
      scope: 'infer:usage-read', service: 'usage', allowServiceIdentity: true,
    });
    expect(mocks.readUsageSummary).toHaveBeenCalledWith(expect.objectContaining({ principalDid: effectiveDid }));
  });

  it('does not allow an acting org to select the raw personal DID', async () => {
    mocks.resolveEffectiveDid.mockResolvedValueOnce({ ok: true, effectiveDid: 'did:imajin:business' });
    const response = await GET(makeReq(`https://kernel.test/usage/api/summary?did=${OWNER_DID}`));
    expect(response.status).toBe(403);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });

  it('returns a permission refusal without querying quantities', async () => {
    mocks.resolveEffectiveDid.mockResolvedValueOnce({ ok: false, error: 'Forbidden', status: 403 });
    expect((await GET(makeReq('https://kernel.test/usage/api/summary'))).status).toBe(403);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });

  it.each([
    { failure: new TypeError('synthetic-private-marker'), errorType: 'TypeError' },
    { failure: 'synthetic-private-marker', errorType: 'string' },
  ])('logs only a safe $errorType discriminator for summary failures', async ({ failure, errorType }) => {
    mocks.readUsageSummary.mockRejectedValueOnce(failure);
    const res = await GET(makeReq('https://kernel.test/usage/api/summary'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Usage summary unavailable' });
    expect(mocks.logError).toHaveBeenCalledWith({ did: OWNER_DID, errorType }, 'usage summary query failed');
    expect(JSON.stringify(mocks.logError.mock.calls)).not.toContain('synthetic-private-marker');
  });
  it('accepts UTC date-only ranges with future endpoints and shares captured now with budget', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary?from=2026-10-01&to=2999-11-01&budgetSince=2026-01-01T00:00:00Z&budgetCap=4000USD'));
    expect(res.status).toBe(200);
    const call = mocks.readUsageSummary.mock.calls[0][0];
    expect(call.costReport.from).toEqual(new Date('2026-10-01T00:00:00Z'));
    expect(call.costReport.to).toEqual(new Date('2999-11-01T00:00:00Z'));
    expect(call.costReport.asOf).toBe(call.budget.now);
  });
  it('passes a cost-report interval independently of window and budget', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary?window=2026-08&budgetSince=2026-01-01T16:13:00Z&budgetCap=4000USD&from=2026-02-01T00:00:00Z&to=2026-02-02T00:00:00Z'));
    expect(res.status).toBe(200);
    expect(mocks.readUsageSummary).toHaveBeenCalledWith(expect.objectContaining({
      windowLabel: '2026-08',
      budget: expect.objectContaining({ since: new Date('2026-01-01T16:13:00Z') }),
      costReport: { from: new Date('2026-02-01T00:00:00Z'), to: new Date('2026-02-02T00:00:00Z'), asOf: expect.any(Date) },
    }));
  });

  it.each([
    'from=2026-01-01T00:00:00Z', 'to=2026-01-02T00:00:00Z',
    'from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z',
    'from=2026-01-02T00:00:00Z&to=2026-01-02T00:00:00Z',
    'from=2026-01-02T00:00&to=2999-01-02T00:00:00Z',
    'from=2026-02-30T00:00:00Z&to=2026-03-02T00:00:00Z',
    'from=2026-02-30&to=2026-03-02',
    'from=2026-01-01T00:00:00Z&from=2026-01-02T00:00:00Z&to=2026-01-03T00:00:00Z',
    'from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z&to=2026-01-03T00:00:00Z',
  ])('rejects invalid report pair without reading the ledger (%s)', async query => {
    const res = await GET(makeReq(`https://kernel.test/usage/api/summary?${query}`));
    expect(res.status).toBe(400);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });
  it('passes paired budget inputs as USD Money independent of the normal window', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary?window=2026-08&budgetSince=2026-01-01T16:13:00Z&budgetCap=4000USD'));
    expect(res.status).toBe(200);
    expect(mocks.readUsageSummary).toHaveBeenCalledWith(expect.objectContaining({
      windowLabel: '2026-08',
      budget: { since: new Date('2026-01-01T16:13:00Z'), cap: { amount: 400000, currency: 'USD' }, now: expect.any(Date) },
    }));
  });

  it.each([
    'budgetSince=2026-01-01T00:00:00Z', 'budgetCap=4000USD',
    'budgetSince=invalid&budgetCap=4000USD', 'budgetSince=2026-02-30T00:00:00Z&budgetCap=4000USD',
    'budgetSince=2026-01-01T00:00:00Z&budgetCap=4000CAD',
    'budgetSince=2026-01-01T00:00:00Z&budgetCap=0USD',
    'budgetSince=2026-01-01T00:00:00Z&budgetCap=4000USD&budgetCap=1USD',
  ])('rejects invalid budget query without reading the ledger (%s)', async query => {
    const res = await GET(makeReq(`https://kernel.test/usage/api/summary?${query}`));
    expect(res.status).toBe(400);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://example.test');
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });
  it('fails closed on auth failure', async () => {
    mocks.resolveEffectiveDid.mockResolvedValueOnce({ ok: false, error: 'Unauthorized', status: 401 });

    const res = await GET(makeReq('https://kernel.test/usage/api/summary'));

    expect(res.status).toBe(401);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });

  it("defaults did to the caller's own effective DID", async () => {
    await GET(makeReq('https://kernel.test/usage/api/summary'));

    expect(mocks.readUsageSummary).toHaveBeenCalledWith(expect.objectContaining({ principalDid: OWNER_DID }));
  });

  it('allows a registered agent (actingFor) to read its principal\'s summary', async () => {
    mocks.resolveEffectiveDid.mockResolvedValueOnce({ ok: true, effectiveDid: OWNER_DID, composedBy: AGENT_DID, via: 'session' });

    const res = await GET(makeReq(`https://kernel.test/usage/api/summary?did=${OWNER_DID}`));

    expect(res.status).toBe(200);
    expect(mocks.readUsageSummary).toHaveBeenCalledWith(expect.objectContaining({ principalDid: OWNER_DID }));
  });

  it('returns 403 for a did that does not match the effective DID', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary?did=did:imajin:someone-else'));

    expect(res.status).toBe(403);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });

  it('defaults window to the current month when absent', async () => {
    await GET(makeReq('https://kernel.test/usage/api/summary'));

    const call = mocks.readUsageSummary.mock.calls[0][0];
    expect(call.windowLabel).toMatch(/^\d{4}-\d{2}$/);
  });

  it('parses an explicit YYYY-MM window', async () => {
    await GET(makeReq('https://kernel.test/usage/api/summary?window=2026-08'));

    expect(mocks.readUsageSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        windowLabel: '2026-08',
        from: new Date('2026-08-01T00:00:00.000Z'),
        to: new Date('2026-09-01T00:00:00.000Z'),
      }),
    );
  });

  it('parses an explicit date-range window', async () => {
    await GET(makeReq('https://kernel.test/usage/api/summary?window=2026-08-01..2026-08-15'));

    expect(mocks.readUsageSummary).toHaveBeenCalledWith(
      expect.objectContaining({ from: new Date('2026-08-01T00:00:00.000Z'), to: new Date('2026-08-16T00:00:00.000Z') }),
    );
  });

  it('rejects a malformed window', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary?window=not-a-window'));

    expect(res.status).toBe(400);
    expect(mocks.readUsageSummary).not.toHaveBeenCalled();
  });

  it('returns the summary body with a no-store cache header', async () => {
    const res = await GET(makeReq('https://kernel.test/usage/api/summary'));

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ did: OWNER_DID, currency: 'USD' });
  });

  it('returns 500 without leaking the underlying failure when the query throws', async () => {
    mocks.readUsageSummary.mockRejectedValueOnce(new Error('sensitive provider failure'));

    const res = await GET(makeReq('https://kernel.test/usage/api/summary'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Usage summary unavailable' });
    expect(mocks.logError).toHaveBeenCalledWith({ did: OWNER_DID, errorType: 'Error' }, 'usage summary query failed');
  });

  it('answers CORS pre-flight', async () => {
    const res = await OPTIONS(makeReq('https://kernel.test/usage/api/summary'));
    expect(res.status).toBe(204);
  });
});

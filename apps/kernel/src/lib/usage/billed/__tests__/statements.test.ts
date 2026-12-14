import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWarpBilledUsageReader } from '../warp';
import { createKimiBilledUsageReader } from '../kimi';
import { KIMI_OFFSET_MS, settledKimiStatementWindows, settledStatementWindows } from '../statement-periods';

const { sql } = vi.hoisted(() => ({ sql: vi.fn() }));
vi.mock('@imajin/db', () => ({ getClient: () => sql }));

const now = new Date('2026-12-13T12:00:00Z');
const warpPeriod = settledStatementWindows(now)[1];
const kimiPeriod = settledStatementWindows(now, KIMI_OFFSET_MS)[1];
const warpBody = () => ({
  period_list: ['2026-11-01'],
  data: { local: { total_credits_spent: [65] }, cloud: { total_credits_spent: [65] } },
});
const kimiBody = () => ({
  data: [{ date: '2026-11-01', total_fee: 123456, model_details: [{ total_fee: 1000 }] }],
  has_more: false, next: null as string | null,
});
const key = 'fixture-not-a-provider-key';

beforeEach(() => { vi.clearAllMocks(); sql.mockResolvedValue([]); });

describe('Warp billed credit statement', () => {
  it('sums local/cloud credits with the shared configured rate and saves pricing evidence', async () => {
    sql.mockResolvedValue([{ value: { usd: 200, credits: 6500 } }]);
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(warpBody()));
    const reader = createWarpBilledUsageReader({ adminApiKey: key, fetchImpl });
    const [line] = await reader.fetch(warpPeriod, 'day');
    expect(line).toMatchObject({ billedUsd: 4, model: null, raw: { credits: 130, creditRate: { usd: 200, credits: 6500 } } });
    const url = new URL(fetchImpl.mock.calls[0][0]);
    expect(url.searchParams.get('start_date')).toBe(warpPeriod.start.toISOString());
    expect(url.searchParams.get('end_date')).toBe(warpPeriod.end.toISOString());
    expect(url.searchParams.get('group_by_period')).toBe('day');
    expect(sql.mock.calls[0][1]).toBe('usage.warp.credit-rate');
  });

  it('uses the same default rate as incurred and preserves explicit zero', async () => {
    const body = warpBody();
    body.data.local.total_credits_spent = [0];
    body.data.cloud.total_credits_spent = [0];
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(body));
    expect(await createWarpBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(warpPeriod, 'day'))
      .toEqual([expect.objectContaining({ billedUsd: 0 })]);
  });

  it.each([null, 'not-a-rate', [], { usd: 0, credits: 1 }, { usd: 1, credits: -1 }])('rejects malformed configured rate %j', async value => {
    sql.mockResolvedValue([{ value }]);
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(warpBody()));
    // A null config uses the existing incurred default.
    const result = createWarpBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(warpPeriod, 'day');
    if (value === null) expect((await result)[0].billedUsd).toBe(2);
    else await expect(result).rejects.toThrow('Warp meter unavailable');
  });

  it.each([
    {},
    { period_list: ['2026-11-01'], data: { local: { total_credits_spent: [] }, cloud: { total_credits_spent: [1] } } },
    { period_list: ['2026-11-01', '2026-11-01'], data: { local: { total_credits_spent: [1, 1] }, cloud: { total_credits_spent: [1, 1] } } },
  ])('rejects malformed or duplicate buckets without inventing zero: %j', async body => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(body));
    await expect(createWarpBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(warpPeriod, 'day')).rejects.toThrow();
  });

  it.each([-1, null, '65', 1e12])('rejects invalid credit totals %j', async credits => {
    const body = { ...warpBody(), data: { local: { total_credits_spent: [credits] }, cloud: { total_credits_spent: [1] } } };
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(body));
    await expect(createWarpBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(warpPeriod, 'day')).rejects.toThrow('Invalid statement amount');
  });
});

describe('Kimi billed daily statement', () => {
  it('paginates with unchanged millisecond filters and uses outer fees including non-token charges', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...kimiBody(), has_more: true, next: 'cursor-2' }))
      .mockResolvedValueOnce(Response.json({ ...kimiBody(), data: [{ date: '2026-11-02', total_fee: 0 }] }));
    const lines = await createKimiBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(kimiPeriod, 'day');
    expect(lines.map(line => line.billedUsd)).toEqual([1.23456, 0]);
    expect(lines[0].period?.start).toEqual(new Date('2026-10-31T16:00:00Z'));
    const urls = fetchImpl.mock.calls.map(call => new URL(call[0]));
    expect(urls[1].searchParams.get('cursor')).toBe('cursor-2');
    for (const url of urls) {
      expect(url.origin).toBe('https://api.moonshot.ai');
      expect(url.searchParams.get('start')).toBe(String(kimiPeriod.start.getTime()));
      expect(url.searchParams.get('end')).toBe(String(kimiPeriod.end.getTime()));
    }
  });

  it.each([-1, 0.5, null, '123', 1e12])('rejects invalid milli-cent fees %j', async total_fee => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ ...kimiBody(), data: [{ date: '2026-11-01', total_fee }] }));
    await expect(createKimiBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(kimiPeriod, 'day')).rejects.toThrow();
  });

  it.each([
    { data: null, has_more: false, next: null },
    { data: [], has_more: 'false', next: null },
    { ...kimiBody(), has_more: true },
    { ...kimiBody(), data: [...kimiBody().data, ...kimiBody().data] },
  ])('rejects invalid envelopes, cursors and duplicate dates: %j', async body => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(body));
    await expect(createKimiBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(kimiPeriod, 'day')).rejects.toThrow();
  });

  it('rejects a cursor cycle instead of looping forever', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => Response.json({ data: [], has_more: true, next: 'same' }));
    await expect(createKimiBilledUsageReader({ adminApiKey: key, fetchImpl }).fetch(kimiPeriod, 'day')).rejects.toThrow('cursor');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe.each([
  ['warp', createWarpBilledUsageReader, warpPeriod],
  ['kimi', createKimiBilledUsageReader, kimiPeriod],
] as const)('%s statement boundaries', (provider, buildReader, period) => {
  it.each([401, 403, 429, 500])('reports %s without including provider response or credentials', async status => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('private-provider-response', { status }));
    await expect(buildReader({ adminApiKey: key, fetchImpl }).fetch(period, 'day')).rejects.toMatchObject({
      provider, status, isAuthError: status === 401 || status === 403,
    });
  });

  it('rejects unsupported monthly granularity before network access', async () => {
    const fetchImpl = vi.fn();
    await expect(buildReader({ adminApiKey: key, fetchImpl }).fetch(period, 'month')).rejects.toThrow('daily buckets');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['2026-02-30', 'not-a-date', '2026-10-01', '2026-12-01'])('rejects invalid or out-of-window date %s', async date => {
    const body = provider === 'warp' ? { ...warpBody(), period_list: [date] } : { ...kimiBody(), data: [{ date, total_fee: 1 }] };
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(body));
    await expect(buildReader({ adminApiKey: key, fetchImpl }).fetch(period, 'day')).rejects.toThrow();
  });
});

it('backfills December across the January year rollover with exact UTC+8 month edges', () => {
  expect(settledStatementWindows(new Date('2027-01-05T12:00:00Z'), KIMI_OFFSET_MS)[1]).toEqual({
    start: new Date('2026-11-30T16:00:00Z'), end: new Date('2026-12-31T16:00:00Z'),
  });
});

it('waits for 07:00 CST before advancing the settled day and last full month', () => {
  const before = settledKimiStatementWindows(new Date('2026-12-31T22:59:59Z'));
  const after = settledKimiStatementWindows(new Date('2026-12-31T23:00:00Z'));
  expect(before[0].end).toEqual(new Date('2026-12-30T16:00:00Z'));
  expect(before[1].end).toEqual(new Date('2026-11-30T16:00:00Z'));
  expect(after[0].end).toEqual(new Date('2026-12-31T16:00:00Z'));
  expect(after[1].end).toEqual(new Date('2026-12-31T16:00:00Z'));
});

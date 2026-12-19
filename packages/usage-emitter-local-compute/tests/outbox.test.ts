import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapObservation } from '../src/mapper';
import { flushOutbox, kernelRequest, Outbox } from '../src/outbox';

const tokens = { getToken: vi.fn(async () => randomUUID()), invalidate: vi.fn() };
const row = mapObservation({ host: 'gx10', service: 'corpus', requestId: 'request-1', timestamp: '2026-12-18T12:00:00Z' }, {});
const root = () => mkdtempSync(join(tmpdir(), 'local-compute-'));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('durable outbox', () => {
  it('persists rows across restart, acknowledges only accepted batches, and retains the journal', async () => {
    const directory = root();
    const outbox = new Outbox(directory);
    outbox.append(row);
    const fetcher = vi.fn(async () => Response.json({ inserted: 1, skipped: 0, rejected: [] }, { status: 202 }));
    vi.stubGlobal('fetch', fetcher);
    const restarted = new Outbox(directory);
    expect(restarted.read().rows).toEqual([row]);
    expect(await flushOutbox(restarted, 'https://kernel.test', tokens)).toBe(1);
    expect(await flushOutbox(new Outbox(directory), 'https://kernel.test', tokens)).toBe(0);
    expect(readFileSync(join(directory, 'observations.jsonl'), 'utf8')).toContain('request-1');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual([row]);
  });

  it.each([
    { inserted: 0, skipped: 0, rejected: [{ index: 0 }] },
    { inserted: 0, skipped: 0, rejected: [] },
    { inserted: -1, skipped: 2, rejected: [] },
    { inserted: 1.5, skipped: -0.5, rejected: [] },
    {},
  ])('does not acknowledge rejected or malformed success %j', async (result) => {
    const outbox = new Outbox(root());
    outbox.append(row);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(result)));
    await expect(flushOutbox(outbox, 'https://kernel.test', tokens)).rejects.toThrow('acknowledge');
    expect(outbox.read().rows).toEqual([row]);
  });

  it('dedupe-skipped retries advance safely, preserving appended-during-flush rows', async () => {
    const outbox = new Outbox(root());
    outbox.append(row);
    vi.stubGlobal('fetch', vi.fn(async () => {
      outbox.append({ ...row, external_id: 'request-2' });
      return Response.json({ inserted: 0, skipped: 1, rejected: [] });
    }));
    expect(await flushOutbox(outbox, 'https://kernel.test', tokens)).toBe(1);
    expect(outbox.read().rows.map(r => r.external_id)).toEqual(['request-2']);
  });

  it('bounds batches to 500 with byte-accurate Unicode cursors', () => {
    const outbox = new Outbox(root());
    for (let i = 0; i < 501; i++) outbox.append({ ...row, external_id: `use-${i}-私` });
    const batch = outbox.read();
    expect(batch.rows).toHaveLength(500);
    outbox.acknowledge(batch.end);
    expect(outbox.read().rows[0].external_id).toBe('use-500-私');
  });

  it.each([-1, 'bad', 0.5])('refuses corrupt cursor %j rather than resetting and duplicating history', (cursor) => {
    const directory = root();
    writeFileSync(join(directory, 'ack.json'), JSON.stringify(cursor));
    expect(() => new Outbox(directory).read()).toThrow('Invalid outbox');
  });

  it('refuses incomplete journal records without silently advancing', () => {
    const directory = root();
    writeFileSync(join(directory, 'observations.jsonl'), '{"partial":');
    expect(() => new Outbox(directory).read()).toThrow('Incomplete');
  });
});

describe('host-authenticated kernel delivery', () => {
  it('uses a body-free authenticated GET for daily summary', async () => {
    const fetcher = vi.fn(async () => Response.json({ incurred: { quantities: [] } }));
    vi.stubGlobal('fetch', fetcher);
    await kernelRequest('https://kernel.test', tokens, '/usage/api/summary?window=2026-12-18..2026-12-18', 'GET', undefined);
    expect(fetcher.mock.calls[0][1]).not.toHaveProperty('body');
  });

  it('refreshes on 401 once, not on permission refusal', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetcher);
    await kernelRequest('https://kernel.test', tokens, '/usage/api/incurred', 'POST', [row]);
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
    expect(tokens.getToken).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error', method: 'POST' });
  });

  it.each([401, 403, 500])('retains failed delivery and never echoes the %i body', async (status) => {
    const fetcher = vi.fn(async () => new Response('private provider details', { status }));
    vi.stubGlobal('fetch', fetcher);
    const outbox = new Outbox(root());
    outbox.append(row);
    await expect(flushOutbox(outbox, 'https://kernel.test', tokens)).rejects.toThrow(`Kernel request failed (${status})`);
    expect(outbox.read().rows).toEqual([row]);
    expect(fetcher).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
  });

  it('retains rows when network delivery throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unavailable')));
    const outbox = new Outbox(root());
    outbox.append(row);
    await expect(flushOutbox(outbox, 'https://kernel.test', tokens)).rejects.toThrow();
    expect(outbox.read().rows).toEqual([row]);
  });
});

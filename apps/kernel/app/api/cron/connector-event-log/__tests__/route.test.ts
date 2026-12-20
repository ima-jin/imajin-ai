import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, dynamic } from '../route';
import { _setCronSecretForTests } from '@/src/cron/secret';
import { describeCronSecretAuthContract } from '@/src/lib/kernel/__tests__/cron-route-contract';
import { KERNEL_CRON_MANIFEST } from '@/src/cron/schedule';
import { randomUUID } from 'node:crypto';

const h = vi.hoisted(() => ({ poll: vi.fn() }));
vi.mock('@/src/lib/kernel/event-log', () => ({ pollEventLogs: h.poll }));

describe('connector event-log cron', () => {
  const request = (headers: Record<string, string> = {}) =>
    new NextRequest('http://localhost/api/cron/connector-event-log', { headers });
  describeCronSecretAuthContract({ makeRequest: request, callRoute: req => GET(req as NextRequest) });
  beforeEach(() => { h.poll.mockReset(); });
  it('schedules dynamic polling and returns metadata counters only', async () => {
    const credential = randomUUID();
    _setCronSecretForTests(credential);
    h.poll.mockResolvedValue({ polled: 1, ingested: 2, divergences: 0, failed: 0 });
    expect(dynamic).toBe('force-dynamic');
    expect(KERNEL_CRON_MANIFEST.jobs).toContainEqual({
      path: '/api/cron/connector-event-log', schedule: '*/10 * * * *', noOverlap: true,
    });
    const response = await GET(request({ authorization: `Bearer ${credential}` }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, polled: 1, ingested: 2, divergences: 0, failed: 0 });
    expect(h.poll).toHaveBeenCalledOnce();
  });
  it('contains storage failures without returning source diagnostics', async () => {
    const credential = randomUUID();
    _setCronSecretForTests(credential);
    h.poll.mockRejectedValue(new Error('private source text'));
    const response = await GET(request({ authorization: `Bearer ${credential}` }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Event-log polling unavailable' });
  });
  it('does not poll without scheduler authority', async () => {
    _setCronSecretForTests(randomUUID());
    expect((await GET(request())).status).toBe(401);
    expect(h.poll).not.toHaveBeenCalled();
  });
});

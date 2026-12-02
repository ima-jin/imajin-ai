import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ auth: vi.fn(), retry: vi.fn() }));
vi.mock('@/src/cron/auth', () => ({ requireCronAuth: mocks.auth }));
vi.mock('@/src/lib/mail/audit', () => ({ retryMailAudits: mocks.retry }));
import { GET, dynamic } from '../route';
const request = new Request('https://kernel.test/api/cron/mail-audit-retry');
beforeEach(() => { vi.resetAllMocks(); mocks.auth.mockResolvedValue(null); });
it.each([401, 503])('denies work with shared cron auth status %s', async status => {
  mocks.auth.mockResolvedValue(new Response(null, { status }));
  expect((await GET(request)).status).toBe(status);
  expect(mocks.retry).not.toHaveBeenCalled();
});
it('returns bounded audit retry counts only when authorized', async () => {
  expect(dynamic).toBe('force-dynamic');
  mocks.retry.mockResolvedValue({ attempted: 2, chained: 1 });
  expect(await (await GET(request)).json()).toEqual({ ok: true, attempted: 2, chained: 1 });
});
it('does not expose internal failures', async () => {
  mocks.retry.mockRejectedValue(new Error('private fixture'));
  const response = await GET(request);
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Mail audit retry unavailable' });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ viewer: vi.fn(), list: vi.fn(), spend: vi.fn() }));
vi.mock('@/src/lib/auth/business-instances', () => ({ requireBusinessViewer: h.viewer }));
vi.mock('@/src/lib/auth/instance-registry', () => ({ listInstances: h.list }));
vi.mock('@/src/lib/usage/summary', () => ({ readInstanceSpend: h.spend }));
import { GET } from '../route';
const request = new Request('http://kernel.test/auth/api/agents/instances/overview');
beforeEach(() => {
  vi.resetAllMocks();
  h.viewer.mockResolvedValue({ ownerDid: 'org', canManage: false });
  h.list.mockResolvedValue([{ instanceId: 'one', agentDid: 'agent', state: 'started' }, { instanceId: 'two', agentDid: 'second', state: 'created' }]);
  h.spend.mockResolvedValue(new Map([['agent', { usd: 1.25, unpriced: 2 }]]));
});
describe('member instance overview route', () => {
  it('returns signed-registry state and scoped metered spend without secret history', async () => {
    const response = await GET(request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      ownerDid: 'org', canManage: false, currency: 'USD',
      instances: [
        { instanceId: 'one', agentDid: 'agent', state: 'started', spend: { usd: 1.25, unpriced: 2 } },
        { instanceId: 'two', agentDid: 'second', state: 'created', spend: { usd: 0, unpriced: 0 } },
      ],
    });
    expect(h.list).toHaveBeenCalledWith('org');
    expect(h.spend).toHaveBeenCalledWith('org', ['agent', 'second']);
  });
  it.each([401, 403])('denies %s before registry and usage reads', async status => {
    h.viewer.mockResolvedValue({ error: 'Denied', status });
    const response = await GET(request);
    expect(response.status).toBe(status);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.spend).not.toHaveBeenCalled();
  });
  it.each(['viewer', 'list', 'spend'] as const)('fails closed on %s failure', async key => {
    h[key].mockRejectedValue(new Error('private storage diagnostics'));
    const response = await GET(request);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private storage');
  });
});

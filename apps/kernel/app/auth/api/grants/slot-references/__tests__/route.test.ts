import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@imajin/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/auth')>(), requireAuth: h.auth,
}));
vi.mock('@/src/lib/kernel/slot-grants', () => ({ listSlotGrants: h.list }));
import { GET } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ identity: { id: 'did:human', subtype: 'human' } });
  h.list.mockResolvedValue([{ grantId: 'owned-grant' }]);
});
const request = (query = '?provider=github') => new Request(`https://kernel.test/auth/api/grants/slot-references${query}`);

describe('slot reference authorization', () => {
  it.each([false, true])('uses the verified personal/org grant owner, org=%s', async org => {
    h.auth.mockResolvedValue({ identity: {
      id: 'did:human', subtype: 'human', ...(org ? { actingAs: 'did:org', actingAsRole: 'admin' } : {}),
    } });
    const response = await GET(request('?provider=github&ownerDid=did:foreign'));
    expect(response.status).toBe(200);
    expect(h.auth).toHaveBeenCalledWith(expect.any(Request), { service: 'auth' });
    expect(h.list).toHaveBeenCalledWith(org ? 'did:org' : 'did:human', 'github');
    expect(await response.json()).toEqual({ ownerDid: org ? 'did:org' : 'did:human', grants: [{ grantId: 'owned-grant' }] });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it.each([
    { error: 'Unauthorized', status: 401 },
    { error: 'Service denied', status: 403 },
    { identity: { id: 'did:human', actingAs: 'did:org', actingAsRole: 'member' } },
    { identity: { id: 'did:agent', subtype: 'agent' } },
    { identity: { id: 'did:human', actingFor: 'did:other' } },
  ])('does not query grants after a refused principal %#', async auth => {
    h.auth.mockResolvedValue(auth);
    expect((await GET(request())).status).toBe('error' in auth ? auth.status : 403);
    expect(h.list).not.toHaveBeenCalled();
  });
  it.each(['', '?provider=unknown', '?provider=../github'])('rejects invalid providers %s', async query => {
    expect((await GET(request(query))).status).toBe(400);
    expect(h.list).not.toHaveBeenCalled();
  });
  it('fails closed without database details when the reference query fails', async () => {
    h.list.mockRejectedValue(new Error('private database diagnostic'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Grant references unavailable' });
  });
});

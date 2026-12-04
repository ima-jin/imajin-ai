import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock('@/src/lib/public-form-guard', () => ({ renderFormToken: mocks.render }));
import { GET } from '../route';
beforeEach(() => { vi.resetAllMocks(); mocks.render.mockResolvedValue('scoped-render-token'); });
describe('dynamic embedded form tokens', () => {
  it.each(['subscribe', 'profile-register'])('issues a non-cacheable token for %s', async scope => {
    const response = await GET(new NextRequest(`http://localhost/api/form-token?scope=${scope}`));
    expect(await response.json()).toEqual({ token: 'scoped-render-token' });
    expect(mocks.render).toHaveBeenCalledWith(scope);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it.each(['', '?scope=unknown'])('refuses unknown form scopes %s', async query => {
    expect((await GET(new NextRequest(`http://localhost/api/form-token${query}`))).status).toBe(400);
    expect(mocks.render).not.toHaveBeenCalled();
  });
  it('fails safely when signing is unavailable', async () => {
    mocks.render.mockRejectedValue(new Error('private detail'));
    const response = await GET(new NextRequest('http://localhost/api/form-token?scope=subscribe'));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private detail');
  });
});

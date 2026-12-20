import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchInventory } from '../client';
import { connectionInput, tagged, personal } from './fixtures';

const fetchMock = vi.fn();
const input = connectionInput();
const token = () => ({ access_token: input.clientId, token_type: 'Bearer', scope: 'devices:core:read' });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

describe('read-only Tailscale transport', () => {
  it('exchanges a fresh downscoped token on every call and only lists devices', async () => {
    for (let i = 0; i < 2; i++) {
      fetchMock.mockResolvedValueOnce(response(token())).mockResolvedValueOnce(response({ devices: [tagged, personal] }));
      expect(await fetchInventory(input, input)).toHaveLength(1);
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.tailscale.com/api/v2/oauth/token');
    expect(opts).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(opts.body.get('scope')).toBe('devices:core:read');
    expect(opts.body.get('grant_type')).toBe('client_credentials');
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.tailscale.com/api/v2/tailnet/veteze.github/devices?fields=all');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ redirect: 'error', cache: 'no-store' });
  });
  it.each([
    { ...token(), scope: 'devices:core' }, { ...token(), scope: 'devices:core:read auth_keys' },
    { ...token(), scope: undefined }, { ...token(), access_token: '' }, { ...token(), token_type: 'Basic' },
  ])('rejects broader or unusable token responses without making a device call', async value => {
    fetchMock.mockResolvedValueOnce(response(value));
    await expect(fetchInventory(input, input)).rejects.toThrow('devices:core:read');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('never propagates a provider body or secret-bearing transport error', async () => {
    fetchMock.mockResolvedValueOnce(response({ error: input.clientSecret }, 403));
    await expect(fetchInventory(input, input)).rejects.toThrow('Tailscale read failed');
    fetchMock.mockRejectedValueOnce(new Error(input.clientSecret));
    await expect(fetchInventory(input, input)).rejects.toThrow('Tailscale read unavailable');
    fetchMock.mockResolvedValueOnce(new Response('invalid'));
    await expect(fetchInventory(input, input)).rejects.toThrow('Invalid Tailscale response');
  });
});

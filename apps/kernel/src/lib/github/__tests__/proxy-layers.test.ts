import { describe, expect, it, vi } from 'vitest';
import { GithubConnectionUnavailable, proxyLayers } from '../proxy-layers';
import type { GitAuthority } from '../git-authority';

const org: GitAuthority = { actorDid: 'agent', ownerDid: 'org', grantId: 'org-grant',
  patLabel: 'work', credential: 'installation', layer: 'org-installation' };
const employee: GitAuthority = { actorDid: 'agent', ownerDid: 'employee', grantId: 'employee-grant',
  patLabel: 'primary', credential: 'oauth', layer: 'employee-connection', fallback: org };
const request = () => new Request('https://kernel.test/github/proxy/repos/org/repo');

describe('employee-first execution', () => {
  it.each([401, 403, 404])('tries the installation only after an explicit %s refusal', async status => {
    const serve = vi.fn().mockResolvedValueOnce(new Response('denied', { status }))
      .mockResolvedValueOnce(new Response('org'));
    expect(await (await proxyLayers(employee, request(), serve)).text()).toBe('org');
    expect(serve.mock.calls.map(([authority]) => authority.layer)).toEqual(['employee-connection', 'org-installation']);
    expect(serve.mock.calls[0][0]).not.toHaveProperty('fallback');
    expect(serve.mock.calls[1][0]).not.toHaveProperty('fallback');
  });
  it.each([200, 201, 429, 500, 502])('does not retry %s, including successful and uncertain writes', async status => {
    const serve = vi.fn().mockResolvedValue(new Response('result', { status }));
    expect((await proxyLayers(employee, request(), serve)).status).toBe(status);
    expect(serve).toHaveBeenCalledTimes(1);
  });
  it('falls through an absent employee connection but not a raw custody, network or signing error', async () => {
    const absent = vi.fn().mockRejectedValueOnce(new GithubConnectionUnavailable()).mockResolvedValueOnce(new Response('org'));
    expect((await proxyLayers(employee, request(), absent)).status).toBe(200);
    const failed = vi.fn().mockRejectedValue(new Error('opaque failure'));
    await expect(proxyLayers(employee, request(), failed)).rejects.toThrow('opaque failure');
    expect(failed).toHaveBeenCalledTimes(1);
  });
  it('replays the original body after refusal without giving the caller either credential', async () => {
    const bodies: string[] = [];
    const serve = vi.fn(async (_authority: GitAuthority, attempt: Request) => {
      bodies.push(await attempt.text());
      return new Response('result', { status: bodies.length === 1 ? 403 : 201 });
    });
    const response = await proxyLayers(employee, new Request(request(), { method: 'POST', body: '{"title":"test"}' }), serve);
    expect(response.status).toBe(201);
    expect(bodies).toEqual(['{"title":"test"}', '{"title":"test"}']);
  });
  it('never adds a fallback to an explicit pin or a single layer', async () => {
    const serve = vi.fn().mockResolvedValue(new Response('denied', { status: 403 }));
    expect((await proxyLayers(org, request(), serve)).status).toBe(403);
    expect(serve).toHaveBeenCalledTimes(1);
  });
  it('preserves a final denial without a third layer', async () => {
    const serve = vi.fn().mockImplementation(async () => new Response('denied', { status: 403 }));
    expect((await proxyLayers(employee, request(), serve)).status).toBe(403);
    expect(serve).toHaveBeenCalledTimes(2);
  });
  it('refuses an oversized layered upload before either upstream attempt', async () => {
    const serve = vi.fn();
    const body = new Uint8Array(8 * 1024 * 1024 + 1);
    const response = await proxyLayers(employee, new Request(request(), { method: 'POST', body }), serve);
    expect(response.status).toBe(413);
    expect(serve).not.toHaveBeenCalled();
  });
  it('does not impose replay limits on a pinned streaming upload', async () => {
    const serve = vi.fn().mockResolvedValue(new Response('ok'));
    const body = new Uint8Array(8 * 1024 * 1024 + 1);
    expect((await proxyLayers(org, new Request(request(), { method: 'POST', body }), serve)).status).toBe(200);
  });
  it('refuses an aborted upload without contacting GitHub', async () => {
    const serve = vi.fn();
    const signal = AbortSignal.abort();
    const response = await proxyLayers(employee, new Request(request(), { method: 'POST', body: '{}', signal }), serve);
    expect(response.status).toBe(408);
    expect(serve).not.toHaveBeenCalled();
  });
});

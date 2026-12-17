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
  const graphql = (query = 'query { viewer { login } }') => new Request('https://kernel.test/github/proxy/graphql', {
    method: 'POST', body: JSON.stringify({ query }), headers: { 'Content-Type': 'application/json' },
  });
  it.each([
    { errors: [{ type: 'FORBIDDEN' }], data: null },
    { errors: [{ type: 'NOT_FOUND' }], data: { repository: null } },
    { errors: [{ message: 'Resource not accessible by integration' }] },
    { errors: [{ type: 'FORBIDDEN' }, { type: 'NOT_FOUND' }], data: {} },
  ])('replays a permission-only query denial with no returned data %#', async denial => {
    const serve = vi.fn().mockResolvedValueOnce(Response.json(denial)).mockResolvedValueOnce(Response.json({ data: { viewer: { login: 'org' } } }));
    const response = await proxyLayers(employee, graphql(), serve);
    expect(await response.json()).toEqual({ data: { viewer: { login: 'org' } } });
    expect(serve.mock.calls.map(call => call[2])).toEqual(['none', 'replayed-org']);
  });
  it.each([
    { errors: [{ type: 'FORBIDDEN' }], data: { viewer: { login: 'employee' }, repository: null } },
    { errors: [{ type: 'FORBIDDEN' }], data: { results: [] } },
    { errors: [{ type: 'INTERNAL' }], data: null },
    { errors: [{ type: 'FORBIDDEN' }, { type: 'INTERNAL' }], data: null },
    { errors: [{ message: 'Unknown error' }], data: null },
    { data: null, errors: [] }, { data: false, errors: [{ type: 'FORBIDDEN' }] },
  ])('returns partial successes and ambiguous GraphQL errors without replay %#', async denial => {
    const serve = vi.fn().mockResolvedValue(Response.json(denial));
    const response = await proxyLayers(employee, graphql(), serve);
    expect(await response.json()).toEqual(denial);
    expect(serve).toHaveBeenCalledTimes(1);
    expect(serve.mock.calls[0][2]).toBe('none');
  });
  it.each([200, 403])('never replays a GraphQL mutation, even a permission-shaped status %s', async status => {
    const denial = { errors: [{ type: 'FORBIDDEN' }], data: null };
    const serve = vi.fn().mockResolvedValue(Response.json(denial, { status }));
    expect(await (await proxyLayers(employee, graphql('mutation { addComment(input:{}) { subject { id } } }'), serve)).json()).toEqual(denial);
    expect(serve).toHaveBeenCalledTimes(1);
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
  it.each([200, 403])('streams an oversized upload only to the employee and preserves status %s', async status => {
    const serve = vi.fn(async (_authority, attempt: Request, disposition: string) => {
      expect(disposition).toBe('skipped-size');
      expect((await attempt.arrayBuffer()).byteLength).toBe(8 * 1024 * 1024 + 1);
      return new Response('employee response', { status });
    });
    const body = new Uint8Array(8 * 1024 * 1024 + 1);
    const response = await proxyLayers(employee, new Request(request(), { method: 'POST', body }), serve);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('employee response');
    expect(response.headers.get('X-Imajin-Fallback')).toBe('skipped-size');
    expect(serve).toHaveBeenCalledTimes(1);
    expect(serve.mock.calls[0][2]).toBe('skipped-size');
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

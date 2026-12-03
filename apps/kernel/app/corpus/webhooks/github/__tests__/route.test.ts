import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '../route';
const { limit } = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@imajin/config', () => ({ rateLimit: limit, getClientIP: () => '127.0.0.1' }));
vi.mock('@/src/lib/kernel/corpus-http', () => ({ corpusServiceUrl: () => 'http://corpus:8003' }));
beforeEach(() => { limit.mockReturnValue({ limited: false }); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
const request = () => new NextRequest('http://localhost/corpus/webhooks/github', {
  method: 'POST', body: '{ "repository": { "full_name": "ima-jin/imajin-ai" } }',
  headers: { Cookie: 'must-not-forward', Authorization: 'must-not-forward', 'X-GitHub-Event': 'issue_comment' },
});
it('streams original bytes and only allowlisted headers to the private daemon', async () => {
  const incoming = request();
  const fetch = vi.fn(async (_url, options) => {
    expect(await new Response(options.body).text()).toBe('{ "repository": { "full_name": "ima-jin/imajin-ai" } }');
    expect(options.headers).not.toHaveProperty('Authorization');
    expect(options.headers).not.toHaveProperty('Cookie');
    expect(options.redirect).toBe('error');
    return new Response(JSON.stringify({ matched: 1 }), { status: 202 });
  });
  vi.stubGlobal('fetch', fetch);
  const result = await POST(incoming);
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual({ accepted: true, matched: 1 });
});
it.each([400, 401, 413, 503, 500])('sanitizes daemon refusal %s', async status => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream private failure', { status })));
  const result = await POST(request());
  expect(result.status).toBe(status === 500 ? 503 : status);
  expect(await result.json()).toEqual({ error: 'GitHub delivery refused' });
});
it('limits abuse before touching the daemon', async () => {
  limit.mockReturnValue({ limited: true });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect((await POST(request())).status).toBe(429);
  expect(fetch).not.toHaveBeenCalled();
});
it('sanitizes transport failures', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('private'); }));
  expect((await POST(request())).status).toBe(503);
});

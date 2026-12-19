import { createServer, request, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComputeProxy, ENDPOINTS, readSessionId } from '../src/proxy';

const servers: Server[] = [];
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  return address.port;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

describe('host-local compute proxy', () => {
  it.each([
    { host: 'gx10', service: 'corpus', path: '/search', contentType: 'application/json', text: '{"results":[]}', quantity: 1, unit: 'requests' },
    { host: 'gx10', service: 'vllm', path: '/v1/chat/completions', contentType: 'text/event-stream', text: 'data: {"usage":{"total_tokens":13}}\n\ndata: [DONE]\n\n', quantity: 13, unit: 'tokens' },
    { host: 'imajin-ml', service: 'whisper', path: '/api/stream2text/transcribe', contentType: 'application/json', text: '{"text":"transcript","duration_seconds":12.5,"processing_time_ms":999}', quantity: 12.5, unit: 'audio_seconds' },
    { host: 'imajin-ml', service: 'ollama', path: '/api/generate', contentType: 'application/x-ndjson', text: '{"done":false,"response":"text"}\n{"done":true,"prompt_eval_count":3,"eval_count":4}\n', quantity: 7, unit: 'tokens' },
  ] as const)('passes $service bytes/auth through and captures exactly one observation', async (fixture) => {
    const received: unknown[] = [];
    const backend = createServer((req, res) => {
      received.push(req.headers);
      req.resume();
      res.writeHead(200, { 'Content-Type': fixture.contentType, 'X-Backend': 'ok' });
      res.write(fixture.text.slice(0, 9));
      res.end(fixture.text.slice(9));
    });
    const upstreamPort = await listen(backend);
    const append = vi.fn();
    const warn = vi.fn();
    const port = await listen(createComputeProxy({
      host: fixture.host, endpoint: { service: fixture.service, upstreamPort, listenPort: 0 }, append, warn,
    }));
    const res = await fetch(`http://127.0.0.1:${port}${fixture.path}`, {
      method: 'POST', headers: { 'X-Imajin-Session': 'run-3139', 'X-Acting-As': 'did:imajin:business', 'X-Caller-DID': 'did:imajin:personal' }, body: '{}',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-backend')).toBe('ok');
    expect(await res.text()).toBe(fixture.text);
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    expect(append.mock.calls[0][0]).toMatchObject({
      source: `infra:${fixture.host}:${fixture.service}`, quantity: fixture.quantity, unit: fixture.unit,
      cost_usd: 0, session_id: 'run-3139',
    });
    expect(append.mock.calls[0][0]).not.toHaveProperty('acting_for');
    expect(received[0]).toMatchObject({ 'x-caller-did': 'did:imajin:personal', 'accept-encoding': 'identity' });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([['GET', '/health', 200], ['POST', '/search', 401], ['POST', '/search', 403], ['POST', '/search', 500]])('does not emit for %s %s status %s', async (method, path, status) => {
    const upstreamPort = await listen(createServer((_req, res) => res.writeHead(Number(status)).end('{}')));
    const append = vi.fn();
    const port = await listen(createComputeProxy({ host: 'gx10', endpoint: { service: 'corpus', upstreamPort, listenPort: 0 }, append, warn: vi.fn() }));
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: String(method) });
    await response.text();
    expect(response.status).toBe(status);
    expect(append).not.toHaveBeenCalled();
  });

  it('rejects invalid session selectors before calling the backend', async () => {
    const backend = vi.fn((_req, res) => res.end('{}'));
    const upstreamPort = await listen(createServer(backend));
    const port = await listen(createComputeProxy({ host: 'gx10', endpoint: { service: 'corpus', upstreamPort, listenPort: 0 }, append: vi.fn(), warn: vi.fn() }));
    expect((await fetch(`http://127.0.0.1:${port}/search`, { method: 'POST', headers: { 'X-Imajin-Session': 'a'.repeat(257) } })).status).toBe(400);
    expect(backend).not.toHaveBeenCalled();
  });

  it('refuses absolute-form outbound targets instead of becoming a forward proxy', async () => {
    const backend = vi.fn((_req, res) => res.end('{}'));
    const upstreamPort = await listen(createServer(backend));
    const port = await listen(createComputeProxy({ host: 'gx10', endpoint: { service: 'corpus', upstreamPort, listenPort: 0 }, append: vi.fn(), warn: vi.fn() }));
    const status = await new Promise(resolve => {
      request({ hostname: '127.0.0.1', port, path: 'http://external.invalid/search' }, res => {
        res.resume();
        resolve(res.statusCode);
      }).end();
    });
    expect(status).toBe(400);
    expect(backend).not.toHaveBeenCalled();
  });

  it('returns 502 when upstream is unavailable and does not emit', async () => {
    const append = vi.fn();
    const port = await listen(createComputeProxy({ host: 'gx10', endpoint: { service: 'corpus', upstreamPort: 0, listenPort: 0 }, append, warn: vi.fn() }));
    const response = await fetch(`http://127.0.0.1:${port}/search`, { method: 'POST' });
    expect(response.status).toBe(502);
    await response.text();
    expect(append).not.toHaveBeenCalled();
  });

  it('warns without leaking a journal failure or changing the compute response', async () => {
    const upstreamPort = await listen(createServer((_req, res) => res.end('{}')));
    const warn = vi.fn();
    const port = await listen(createComputeProxy({
      host: 'gx10', endpoint: { service: 'corpus', upstreamPort, listenPort: 0 },
      append: () => { throw new Error('private filesystem details'); }, warn,
    }));
    expect(await (await fetch(`http://127.0.0.1:${port}/search`, { method: 'POST' })).text()).toBe('{}');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith());
  });

  it('pins all default listeners to distinct ports and validates session aliases', () => {
    const endpoints = Object.values(ENDPOINTS).flat();
    expect(new Set(endpoints.map(endpoint => endpoint.listenPort)).size).toBe(6);
    expect(readSessionId({ 'x-session-id': 'legacy-run' })).toBe('legacy-run');
    expect(readSessionId({})).toBeUndefined();
    for (const invalid of ['', ' ', ['a', 'b']]) expect(() => readSessionId({ 'x-imajin-session': invalid })).toThrow();
  });
});

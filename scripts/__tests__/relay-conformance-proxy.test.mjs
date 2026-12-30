import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createConformanceProxy } from '../relay-conformance-proxy.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

it('transports the root suite to a mount without changing proof bytes, query, method or body', async () => {
  const seen = [];
  const target = createServer(async (incoming, outgoing) => {
    let body = '';
    for await (const chunk of incoming) body += chunk;
    seen.push({ path: incoming.url, method: incoming.method, auth: incoming.headers.authorization, body });
    outgoing.writeHead(409, { 'content-type': 'application/json' });
    outgoing.end('{"error":"request already seen"}');
  });
  const origin = await listen(target);
  const proxy = createConformanceProxy(`${origin}/relay/`);
  try {
    const url = await listen(proxy);
    const response = await fetch(`${url}/proof/v1/operations?one=1&two=2`, {
      method: 'POST', headers: { authorization: 'DFOS unchanged-proof' }, body: '{"operations":[]}',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'request already seen' });
    expect(seen).toEqual([{
      path: '/relay/proof/v1/operations?one=1&two=2', method: 'POST',
      auth: 'DFOS unchanged-proof', body: '{"operations":[]}',
    }]);
  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

it.each(['file:///tmp/relay', 'https://user:pass@example.com/relay', 'https://example.com?token=1', 'https://example.com#fragment'])(
  'rejects an invalid target %s', target => expect(() => createConformanceProxy(target)).toThrow(),
);

it('returns 502 on an upstream transport failure without echoing request credentials', async () => {
  const unavailable = createServer();
  const origin = await listen(unavailable);
  await new Promise(resolve => unavailable.close(resolve));
  const proxy = createConformanceProxy(origin);
  try {
    const response = await fetch(await listen(proxy), { headers: { authorization: 'DFOS private-proof' } });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('');
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
});

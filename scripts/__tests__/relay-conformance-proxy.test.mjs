import { it, expect } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { createConformanceProxy } from '../relay-conformance-proxy.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function rawRequest(origin, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(origin, { path, headers }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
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

it.each([
  '/proof/v1/identities/did%3Adfos%3Atest?after=a%2Fb&next=%26',
  '/proof/v1/log?next=https%3A%2F%2Fattacker.invalid%2Foutside',
  '/proof/v1/log?after=a%7Cb',
])('preserves the mounted path/query bytes without changing the fixed destination: %s', async path => {
  const seen = [];
  const target = createServer((incoming, outgoing) => {
    seen.push({ path: incoming.url, host: incoming.headers.host });
    outgoing.end();
  });
  const origin = await listen(target);
  const proxy = createConformanceProxy(`${origin}/relay`);
  try {
    expect((await rawRequest(await listen(proxy), path)).status).toBe(200);
    expect(seen).toEqual([{ path: `/relay${path}`, host: new URL(origin).host }]);
  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

it.each([
  'http://attacker.invalid/proof/v1/operations',
  '//attacker.invalid/proof/v1/operations',
  '/../outside',
  '/proof/../../outside',
  '/%2e%2e/outside',
  '/proof/%2e%2e%2f%2e%2e/outside',
  '/./proof/v1/log',
  '/\\attacker.invalid/outside',
  '/proof/%5c..%5coutside',
  '/invalid%ZZ',
  '/proof/v1/log#fragment',
  '/raw-é',
  '/raw|pipe',
  '/raw{brace}',
])('refuses request target %s with 400 before contacting the upstream', async path => {
  const seen = [];
  const target = createServer((incoming, outgoing) => {
    seen.push(incoming.url);
    outgoing.end();
  });
  const proxy = createConformanceProxy(`${await listen(target)}/relay`);
  try {
    const response = await rawRequest(await listen(proxy), path);
    expect(response.status).toBe(400);
    expect(seen).toEqual([]);
  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

it('rejects absolute-form targets even when they name the configured upstream origin', async () => {
  const seen = [];
  const target = createServer((incoming, outgoing) => {
    seen.push(incoming.url);
    outgoing.end();
  });
  const origin = await listen(target);
  const proxy = createConformanceProxy(`${origin}/relay`);
  try {
    expect((await rawRequest(await listen(proxy), `${origin}/proof/v1/log`)).status).toBe(400);
    expect(seen).toEqual([]);
  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

it('forwards only explicit request headers and uses the configured host, ignoring prototype/header smuggling', async () => {
  let seen;
  const target = createServer((incoming, outgoing) => {
    seen = incoming.headers;
    outgoing.end();
  });
  const origin = await listen(target);
  const proxy = createConformanceProxy(`${origin}/relay`);
  const headers = Object.create(null);
  for (const [name, value] of [
    ['__proto__', 'polluted'], ['constructor', 'polluted'], ['prototype', 'polluted'],
    ['host', 'attacker.invalid'], ['x-forwarded-host', 'attacker.invalid'],
    ['cookie', 'untrusted-session'], ['x-arbitrary', 'not-allowed'],
    ['content-type', 'application/json'], ['content-length', '0'],
    ['accept', 'application/json'], ['authorization', 'DFOS unchanged-proof'],
    ['x-credential', 'unchanged-resource-credential'],
  ]) headers[name] = value;
  try {
    expect((await rawRequest(await listen(proxy), '/proof/v1/log', headers)).status).toBe(200);
    expect(seen).toMatchObject({
      host: new URL(origin).host, 'content-type': 'application/json', 'content-length': '0',
      accept: 'application/json', authorization: 'DFOS unchanged-proof',
      'x-credential': 'unchanged-resource-credential',
    });
    for (const name of ['__proto__', 'constructor', 'prototype', 'x-forwarded-host', 'cookie', 'x-arbitrary']) {
      expect(Object.hasOwn(seen, name)).toBe(false);
    }
    expect(Object.prototype).not.toHaveProperty('polluted');
  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

it.each(['https://attacker.invalid/redirect', '//attacker.invalid/redirect', '/relay/local'])(
  'omits upstream Location %s and all other unapproved response headers', async location => {
    const target = createServer((_incoming, outgoing) => {
      const headers = Object.create(null);
      headers.location = location;
      headers['__proto__'] = 'polluted';
      headers.constructor = 'polluted';
      headers.prototype = 'polluted';
      headers['set-cookie'] = 'untrusted-session';
      headers['x-arbitrary'] = 'not-allowed';
      headers['content-type'] = 'application/json';
      headers['content-length'] = '2';
      headers['cache-control'] = 'no-store';
      headers.etag = '"fixture"';
      headers['retry-after'] = '1';
      headers['www-authenticate'] = 'DFOS';
      outgoing.writeHead(302, headers);
      outgoing.end('{}');
    });
    const proxy = createConformanceProxy(`${await listen(target)}/relay`);
    try {
      const response = await rawRequest(await listen(proxy), '/proof/v1/log');
      expect(response.status).toBe(302);
      expect(response.body).toBe('{}');
      for (const name of ['location', '__proto__', 'constructor', 'prototype', 'set-cookie', 'x-arbitrary']) {
        expect(Object.hasOwn(response.headers, name)).toBe(false);
      }
      expect(response.headers).toMatchObject({
        'content-type': 'application/json', 'content-length': '2', 'cache-control': 'no-store',
        etag: '"fixture"', 'retry-after': '1', 'www-authenticate': 'DFOS',
      });
      expect(Object.prototype).not.toHaveProperty('polluted');
    } finally {
      proxy.closeAllConnections();
      target.closeAllConnections();
      await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => target.close(resolve))]);
    }
  },
);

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

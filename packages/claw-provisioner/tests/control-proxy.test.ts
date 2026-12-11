import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createControlProxy, validateControlProxyConfig, requestGateway, type ControlProxyConfig } from '../src/control-proxy';

const config: ControlProxyConfig = {
  kernelBaseUrl: 'https://kernel.example', publicOrigin: 'https://box.example',
  appId: 'app_box', agentDid: 'did:imajin:box', port: 18790, gatewayPort: 18789,
};
const opaque = () => randomBytes(32).toString('hex');
let proxy: ReturnType<typeof createControlProxy>;
let gateway: Server;
let port: number;
let gatewayPort: number;
let admitted: boolean;
let unavailable: boolean;
let incoming: IncomingHttpHeaders[];
let incomingPaths: string[];
let fetchImpl: ReturnType<typeof vi.fn>;
let appToken: string;
let currentDid: string;

async function call(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method,
      headers: { Host: 'box.example', 'x-forwarded-for': '198.51.100.42', ...headers },
    }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject).end();
  });
}

async function begin(query = '') {
  const login = await call(`/_imajin/login${query}`);
  const state = new URL(login.headers.location!).searchParams.get('state')!;
  const stateCookie = login.headers['set-cookie']![0].split(';')[0];
  return { login, state, stateCookie };
}
async function finish(query = '') {
  const { state, stateCookie } = await begin(query);
  return call(`/_imajin/callback?state=${state}&code=${opaque()}`, { cookie: stateCookie });
}
async function session(query = '') {
  const result = await finish(query);
  expect(result.status).toBe(302);
  return result.headers['set-cookie']!.find(value => value.startsWith('__Host-imajin_control='))!.split(';')[0];
}

beforeEach(async () => {
  incoming = [];
  incomingPaths = [];
  admitted = true;
  unavailable = false;
  currentDid = 'did:imajin:owner';
  appToken = opaque();
  gateway = createServer((req, res) => {
    incoming.push(req.headers);
    incomingPaths.push(req.url ?? '');
    res.setHeader('Set-Cookie', 'upstream=not-forwarded');
    res.setHeader('Location', 'https://foreign.example');
    res.setHeader('Refresh', '0;url=https://foreign.example');
    res.end('Control UI');
  });
  gateway.on('upgrade', (req, socket) => {
    incoming.push(req.headers);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', data => socket.write(data));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  gatewayPort = (gateway.address() as AddressInfo).port;
  fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/auth/api/apps/token')) {
      return Response.json({ token: appToken, subjectDid: 'did:imajin:human', attestationId: 'att_consent' });
    }
    expect(url).toBe(`${config.kernelBaseUrl}/auth/api/agents/control-access`);
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${appToken}`);
    if (unavailable) throw new Error('offline');
    return admitted ? Response.json({ did: currentDid }) : Response.json({}, { status: 403 });
  });
  proxy = createControlProxy({ ...config, gatewayPort }, { sign: () => opaque(), fetchImpl, recheckMs: 20 });
  // Ephemeral port for isolated tests; the production listen() always binds loopback.
  proxy.server.listen(0, '127.0.0.1');
  await once(proxy.server, 'listening');
  port = (proxy.server.address() as AddressInfo).port;
});
afterEach(async () => {
  const closed = once(proxy.server, 'close');
  proxy.close();
  proxy.server.closeAllConnections();
  await closed;
  gateway.close();
  gateway.closeAllConnections();
  vi.restoreAllMocks();
});

describe('Control UI proxy', () => {
  it('redirects unauthenticated visitors to existing Imajin consent, with a secure host-only state cookie', async () => {
    expect((await call('/', { accept: 'text/html' })).headers.location).toBe('/_imajin/login');
    const { login, state } = await begin();
    const url = new URL(login.headers.location!);
    expect(url.origin).toBe(config.kernelBaseUrl);
    expect(url.pathname).toBe('/auth/authorize');
    expect(url.searchParams.get('app_id')).toBe(config.appId);
    expect(url.searchParams.get('scopes')).toBe('identity:read');
    expect(state).toMatch(/^[a-f0-9]{64}$/);
    expect(login.headers['set-cookie']![0]).toContain('Secure; HttpOnly; SameSite=Lax');
    expect(login.headers['set-cookie']![0]).not.toContain('Domain=');
    expect(incoming).toHaveLength(0);
  });
  it('does not start sign-in or overwrite state for unauthenticated background resources', async () => {
    const { state, stateCookie } = await begin();
    const imageHeaders = { cookie: stateCookie, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image', accept: 'image/*' };
    for (const path of ['/favicon.ico', '/control-ui-config.json', '/_imajin/login']) {
      const resource = await call(path, imageHeaders);
      expect(resource.status).toBe(401);
      expect(resource.headers.location).toBeUndefined();
      expect(resource.headers['set-cookie']).toBeUndefined();
    }
    const callback = await call(`/_imajin/callback?state=${state}&code=${opaque()}`, { cookie: stateCookie });
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe('/');
  });
  it.each([
    [{ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, 302],
    [{ accept: 'text/html' }, 302],
    [{ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', accept: 'text/html' }, 401],
    [{ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', accept: 'text/html' }, 401],
    [{}, 401],
  ])('selects document sign-in without treating metadata as identity: %j', async (headers, status) => {
    const result = await call('/', headers as Record<string, string>);
    expect(result.status).toBe(status);
    expect(result.headers['set-cookie']).toBeUndefined();
  });
  it('never treats an unauthenticated mutation as a sign-in navigation', async () => {
    const result = await call('/api/action', {
      origin: config.publicOrigin, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
    }, 'POST');
    expect(result.status).toBe(401);
    expect(result.headers.location).toBeUndefined();
  });
  it('lets the verified owner reach the gateway, discarding forged identity and credential headers', async () => {
    const cookie = await session();
    const result = await call('/', {
      cookie, 'x-imajin-did': 'did:imajin:forged', 'x-forwarded-user': 'forged',
      'x-acting-as': 'did:imajin:forged', authorization: `Bearer ${opaque()}`,
      'x-forwarded-proto': 'http', forwarded: 'forged',
    });
    expect(result.text).toBe('Control UI');
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
    expect(result.headers.refresh).toBeUndefined();
    expect(incoming[0]).toMatchObject({
      'x-imajin-did': currentDid, 'x-forwarded-proto': 'https',
      'x-forwarded-host': 'box.example', 'x-forwarded-for': '198.51.100.42',
    });
    for (const name of ['cookie', 'authorization', 'x-acting-as', 'forwarded', 'x-forwarded-user']) {
      expect(incoming[0][name]).toBeUndefined();
    }
  });
  it('binds explicit org selection to login state and passes it only to canonical kernel authorization', async () => {
    currentDid = 'did:imajin:org';
    const cookie = await session('?actingAs=did:imajin:org');
    await call('/', { cookie, 'x-acting-as': 'did:imajin:other' });
    const checks = fetchImpl.mock.calls.filter(([url]) => url.endsWith('/control-access'));
    expect(checks.every(([, init]) => new Headers(init.headers).get('x-acting-as') === currentDid)).toBe(true);
    expect(incoming[0]['x-imajin-did']).toBe(currentDid);
  });
  it('refuses a signed-in DID without a grant and never creates a session', async () => {
    admitted = false;
    const result = await finish();
    expect(result.status).toBe(302);
    expect(result.headers.location).toBe('/_imajin/refused');
    expect((await call('/_imajin/refused')).status).toBe(403);
    expect(result.text).toBe('Control UI access refused');
    expect(result.headers['set-cookie']).toHaveLength(1);
    expect(incoming).toHaveLength(0);
  });
  it('rechecks grants on every request and refuses the same cookie immediately after revocation', async () => {
    const cookie = await session();
    expect((await call('/', { cookie })).status).toBe(200);
    admitted = false;
    expect((await call('/', { cookie })).status).toBe(403);
    expect(incoming).toHaveLength(1);
  });
  it('fails closed on kernel outage, invalid identity response and exchange failure', async () => {
    const cookie = await session();
    unavailable = true;
    expect((await call('/', { cookie })).status).toBe(503);
    fetchImpl.mockResolvedValueOnce(Response.json({ did: 'forged' }));
    expect((await call('/', { cookie })).status).toBe(403);
    fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    expect((await finish()).headers.location).toBe('/_imajin/refused');
    expect(incoming).toHaveLength(0);
  });
  it('requires matching, unexpired, single-use browser state and a valid code', async () => {
    const { state, stateCookie } = await begin();
    const path = `/_imajin/callback?state=${state}&code=${opaque()}`;
    expect((await call(path)).headers.location).toBe('/_imajin/refused');
    expect((await call(path, { cookie: `${stateCookie}; ${stateCookie}` })).headers.location).toBe('/_imajin/refused');
    expect((await call(`/_imajin/callback?state=${state}&code=bad`, { cookie: stateCookie })).headers.location).toBe('/_imajin/refused');
    expect((await call(path, { cookie: stateCookie })).status).toBe(302);
    expect((await call(path, { cookie: stateCookie })).headers.location).toBe('/_imajin/refused');
    const expired = await begin();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
    expect((await call(`/_imajin/callback?state=${expired.state}&code=${opaque()}`, { cookie: expired.stateCookie })).headers.location).toBe('/_imajin/refused');
  });
  it('refuses expired sessions even when the kernel would still allow the DID', async () => {
    const cookie = await session();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001);
    expect((await call('/', { cookie })).status).toBe(403);
  });
  it('refuses malformed acting identity, callback methods and cross-origin mutation', async () => {
    expect((await call('/_imajin/login?actingAs=not-a-did')).status).toBe(400);
    expect((await call('/_imajin/login', {}, 'POST')).status).toBe(405);
    expect((await call('/_imajin/callback', {}, 'POST')).status).toBe(405);
    const cookie = await session();
    expect((await call('/api/change', { cookie, origin: 'https://evil.example' }, 'POST')).status).toBe(403);
    expect((await call('/api/change', { cookie, origin: config.publicOrigin }, 'POST')).status).toBe(200);
  });
  it.each(['127.0.0.1', '::ffff:127.0.0.1', '198.51.100.1, 198.51.100.2', 'not-ip', ''])('refuses untrustworthy TLS client address %s', async address => {
    const cookie = await session();
    expect((await call('/', { cookie, 'x-forwarded-for': address })).status).toBe(503);
    expect(incoming).toHaveLength(0);
  });
  it('does not use Host or forwarded-host as a redirect authority', async () => {
    expect((await call('/_imajin/login', { Host: 'evil.example' })).status).toBe(503);
    expect((await call('//evil.example')).status).toBe(503);
  });
  it('rejects external direct-port connections to both local listeners', async () => {
    expect((proxy.server.address() as AddressInfo).address).toBe('127.0.0.1');
    const external = Object.values(networkInterfaces()).flat().find(address => address && !address.internal && address.family === 'IPv4');
    expect(external).toBeDefined();
    for (const target of [port, gatewayPort]) {
      const socket = connect({ host: external!.address, port: target });
      const [error] = await once(socket, 'error');
      expect(error.code).toBe('ECONNREFUSED');
      socket.destroy();
    }
  });
  it.each(['/https://foreign.example', '/\\foreign.example', '/api?next=https://foreign.example'])('refuses non-origin-form transport selectors %s', async path => {
    const cookie = await session();
    expect((await call(path, { cookie })).status).toBe(503);
    expect(incoming).toHaveLength(0);
  });
  it('keeps encoded URL parameters on the fixed local gateway destination', async () => {
    const cookie = await session();
    expect((await call('/api?next=https%3A%2F%2Fforeign.example', { cookie })).status).toBe(200);
    expect(incoming[0].host).toBe(`127.0.0.1:${gatewayPort}`);
    expect(incomingPaths[0]).toBe('/api?next=https%3A%2F%2Fforeign.example');
  });
  it('preserves encoded path/query semantics and refuses malformed path escapes', async () => {
    const cookie = await session();
    const path = '/api/path%20with%20space?one=a%20b&literal=%2B';
    expect((await call(path, { cookie })).status).toBe(200);
    expect(incomingPaths[0]).toBe(path);
    expect((await call('/api/%zz', { cookie })).status).toBe(503);
    expect(incoming).toHaveLength(1);
  });
  it('never lets extra caller options override the validated socket destination', async () => {
    const options = { hostname: 'foreign.example', port: 1, method: 'GET' };
    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = requestGateway(new URL(`http://127.0.0.1:${gatewayPort}/`), gatewayPort, options, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode!));
      });
      outgoing.on('error', reject).end();
    });
    expect(status).toBe(200);
    expect(incoming[0].host).toBe(`127.0.0.1:${gatewayPort}`);
  });
  it('returns a bounded failure when the local gateway is down', async () => {
    const cookie = await session();
    gateway.close();
    expect((await call('/', { cookie })).status).toBe(502);
  });
  it('survives a reset while WebSocket authorization is pending without reaching the gateway', async () => {
    const cookie = await session();
    let complete!: (response: Response) => void;
    let started!: () => void;
    const authorizing = new Promise<void>(resolve => { started = resolve; });
    fetchImpl.mockImplementationOnce(() => {
      started();
      return new Promise<Response>(resolve => { complete = resolve; });
    });
    const socket = connect({ host: '127.0.0.1', port });
    await once(socket, 'connect');
    socket.write(`GET / HTTP/1.1\r\nHost: box.example\r\nOrigin: ${config.publicOrigin}\r\nCookie: ${cookie}\r\nX-Forwarded-For: 198.51.100.42\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    await authorizing;
    const closed = once(socket, 'close');
    socket.resetAndDestroy();
    await closed;
    await new Promise(resolve => setTimeout(resolve, 20));
    complete(Response.json({ did: currentDid }));
    expect((await call('/')).status).toBe(401);
    expect(incoming).toHaveLength(0);
  });
  it('disconnects an already-open WebSocket after revocation', async () => {
    const cookie = await session();
    const socket = connect({ host: '127.0.0.1', port });
    const data = once(socket, 'data');
    socket.write(`GET / HTTP/1.1\r\nHost: box.example\r\nOrigin: ${config.publicOrigin}\r\nCookie: ${cookie}\r\nX-Forwarded-For: 198.51.100.42\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    expect((await data)[0].toString()).toContain('101 Switching Protocols');
    expect(incoming[0]['x-imajin-did']).toBe(currentDid);
    const closed = once(socket, 'close');
    admitted = false;
    await closed;
  });
  it.each([undefined, 'https://evil.example', config.publicOrigin])('refuses unauthenticated or cross-origin WebSockets (%s)', async origin => {
    const socket = connect({ host: '127.0.0.1', port });
    const data = once(socket, 'data');
    socket.write(`GET / HTTP/1.1\r\nHost: box.example\r\n${origin ? `Origin: ${origin}\r\n` : ''}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    expect((await data)[0].toString()).toContain('403 Forbidden');
    socket.destroy();
    expect(incoming).toHaveLength(0);
  });
});

describe('proxy configuration boundary', () => {
  it.each([
    'http://foreign.example:18789/', 'https://127.0.0.1:18789/',
    'http://127.0.0.1:18790/', 'http://user@127.0.0.1:18789/', 'http://user:pass@127.0.0.1:18789/',
    'http://127.0.0.1:18789/#fragment', 'http://127.0.0.1:18789/?next=https://foreign.example',
    'http://127.0.0.1:18789//foreign.example',
  ])('refuses a disallowed final socket destination %s', target => {
    expect(() => requestGateway(new URL(target), 18789, {})).toThrow('Gateway destination refused');
  });
  it('accepts only fixed, distinct loopback ports and exact HTTPS origins', () => {
    expect(() => validateControlProxyConfig(config)).not.toThrow();
    for (const patch of [
      { publicOrigin: 'http://box.example' }, { publicOrigin: 'https://box.example/path' },
      { kernelBaseUrl: 'http://kernel.example' },
      { kernelBaseUrl: 'https://user:password@kernel.example' }, { publicOrigin: 'https://box.example/' },
      { appId: '' }, { agentDid: 'not-did' }, { port: 80 }, { port: 65536 }, { port: 1234.5 },
      { gatewayPort: config.port },
    ]) expect(() => validateControlProxyConfig({ ...config, ...patch })).toThrow();
  });
});

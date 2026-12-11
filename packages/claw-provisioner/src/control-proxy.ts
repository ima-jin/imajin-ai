import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse, type RequestOptions } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { exchangeAppSignInCode, matchesSignInState } from '@imajin/auth-client/sign-in';

export interface ControlProxyConfig {
  kernelBaseUrl: string;
  publicOrigin: string;
  appId: string;
  agentDid: string;
  port: number;
  gatewayPort: number;
}

interface BrowserSession {
  token: string;
  actingAs?: string;
  expires: number;
}

const SESSION = '__Host-imajin_control';
const STATE = '__Host-imajin_control_state';
const SESSION_MS = 600_000;
const STATE_MS = 300_000;
const MAX_SESSIONS = 1000;
const RECHECK_MS = 15_000;
const hex = () => randomBytes(32).toString('hex');
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;
const loopback = new Set(['127.0.0.1', '::1']);
const normalizedIp = (value: string) => value.startsWith('::ffff:') ? value.slice(7) : value;

/** Only origin-form paths reach the fixed loopback upstream, never absolute URLs. */
function gatewayPath(value: string | undefined): string {
  if (!value || !/^\/[A-Za-z0-9_./?=&%+~-]*$/.test(value) || value.startsWith('//')) {
    throw new Error('Invalid gateway request path');
  }
  return value;
}

function gatewayTarget(value: string | undefined, port: number): URL {
  const relative = new URL(gatewayPath(value), 'http://127.0.0.1');
  const target = new URL('http://127.0.0.1');
  // Re-encode each component, never concatenate a raw browser URL into the
  // destination. Encoded slashes and URL-valued query parameters stay data.
  target.pathname = relative.pathname.split('/')
    .map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/');
  target.search = Array.from(relative.searchParams, ([name, entry]) =>
    encodeURIComponent(name) + '=' + encodeURIComponent(entry)).join('&');
  target.protocol = 'http:';
  target.hostname = '127.0.0.1';
  target.port = String(port);
  return target;
}

/** Recheck the complete destination at the socket boundary, not only its builder. */
export function requestGateway(target: URL, port: number, options: Pick<RequestOptions, 'method' | 'headers'>, response?: (message: IncomingMessage) => void) {
  const path = target.pathname + target.search;
  if (target.protocol === 'http:' && target.hostname === '127.0.0.1' &&
      target.port === String(port) && !target.username && !target.password && !target.hash &&
      /^\/(?!\/)[A-Za-z0-9_./?=&%+~-]*$/.test(path)) {
    // The HTTP destination contains no browser-derived data. Only the separately
    // validated origin-form request target is supplied in the options overload.
    const endpoint = new URL('http://127.0.0.1');
    endpoint.port = String(port);
    return httpRequest(endpoint, { path, method: options.method, headers: options.headers }, response);
  }
  throw new Error('Gateway destination refused');
}

/** Config is operator-controlled, but a typo must not expose a new trust boundary. */
export function validateControlProxyConfig(config: ControlProxyConfig): void {
  for (const value of [config.kernelBaseUrl, config.publicOrigin]) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password) {
      throw new Error('Control proxy requires exact HTTPS origins');
    }
  }
  if (!config.appId || !didPattern.test(config.agentDid)) throw new Error('Registered agent app required');
  for (const port of [config.port, config.gatewayPort]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid loopback port');
  }
  if (config.port === config.gatewayPort) throw new Error('Proxy and gateway ports must differ');
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  const values = (req.headers.cookie ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith(`${name}=`));
  return values.length === 1 ? values[0].slice(name.length + 1) : undefined;
}

function setCookie(name: string, value: string, seconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

function isDocumentNavigation(req: IncomingMessage): boolean {
  if (!['GET', 'HEAD'].includes(req.method ?? '')) return false;
  const mode = req.headers['sec-fetch-mode'];
  const destination = req.headers['sec-fetch-dest'];
  if (mode !== undefined || destination !== undefined) {
    return mode === 'navigate' && destination === 'document';
  }
  // Older desktop browsers may not send Fetch Metadata.
  return req.headers.accept?.includes('text/html') ?? false;
}

function reply(res: ServerResponse, status: number, text: string, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...headers,
  });
  res.end(text);
}

function refuseCallback(res: ServerResponse) {
  // Do not leave even a consumed one-time code in the visible refusal URL.
  reply(res, 302, 'Control UI access refused', {
    Location: '/_imajin/refused', 'Set-Cookie': setCookie(STATE, '', 0),
  });
}

/** An allowlist prevents browser-controlled identity, forwarding and hop headers leaking upstream. */
function gatewayHeaders(req: IncomingMessage, config: ControlProxyConfig, did: string) {
  const headers: Record<string, string | string[]> = {};
  for (const name of ['accept', 'accept-encoding', 'accept-language', 'content-type', 'content-length',
    'user-agent', 'if-none-match', 'if-modified-since', 'sec-websocket-key', 'sec-websocket-version',
    'sec-websocket-protocol', 'sec-websocket-extensions']) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  const clientIp = req.headers['x-forwarded-for'];
  // The sole ingress is the local TLS proxy, which overwrites this header.
  if (typeof clientIp !== 'string' || !isIP(clientIp) || loopback.has(normalizedIp(clientIp))) {
    throw new Error('TLS proxy client address required');
  }
  return {
    ...headers, host: `127.0.0.1:${config.gatewayPort}`, origin: config.publicOrigin,
    'x-imajin-did': did, 'x-forwarded-for': clientIp,
    'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(config.publicOrigin).host,
  };
}

function responseHeaders(headers: IncomingMessage['headers']) {
  const output: IncomingMessage['headers'] = {};
  // No upstream cookies, Location, Refresh or hop-by-hop response headers.
  for (const name of ['content-type', 'content-length', 'content-encoding', 'cache-control',
    'etag', 'last-modified', 'content-security-policy', 'x-content-type-options',
    'sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
    if (headers[name] !== undefined) output[name] = headers[name];
  }
  return output;
}

function watchConnection(socket: Duplex, peer: Duplex, check: () => Promise<string | null>, did: string, ms: number) {
  let checking = false;
  const poll = async () => {
    if (checking) return;
    checking = true;
    try {
      if (await check() !== did) socket.destroy();
    } catch {
      socket.destroy();
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => { void poll(); }, ms);
  timer.unref();
  socket.on('close', () => { clearInterval(timer); peer.destroy(); });
  peer.on('close', () => socket.destroy());
  peer.on('error', () => socket.destroy());
  socket.on('error', () => peer.destroy());
}

export function createControlProxy(config: ControlProxyConfig, dependencies: {
  sign: (challenge: string) => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Allows deterministic socket-expiry tests; production always uses the fixed bound. */
  recheckMs?: number;
}) {
  validateControlProxyConfig(config);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const authorizationEndpoint = new URL('/auth/api/agents/control-access', config.kernelBaseUrl).href;
  const sessions = new Map<string, BrowserSession>();
  const pending = new Map<string, { expires: number; actingAs?: string }>();
  const connections = new Set<Duplex>();
  const sweep = () => {
    for (const [id, value] of sessions) if (value.expires <= Date.now()) sessions.delete(id);
    for (const [id, value] of pending) if (value.expires <= Date.now()) pending.delete(id);
  };
  const authorize = async (session: BrowserSession): Promise<string | null> => {
    if (session.expires <= Date.now()) return null;
    const response = await fetchImpl(authorizationEndpoint, {
      headers: { Authorization: `Bearer ${session.token}`, ...(session.actingAs ? { 'x-acting-as': session.actingAs } : {}) },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return typeof body?.did === 'string' && didPattern.test(body.did) ? body.did : null;
  };
  const requestUrl = (req: IncomingMessage) => {
    if (!loopback.has(normalizedIp(req.socket.remoteAddress ?? '')) || req.headers.host !== new URL(config.publicOrigin).host ||
        !req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error('Untrusted ingress');
    return new URL(req.url, config.publicOrigin);
  };
  const sessionFor = (req: IncomingMessage) => sessions.get(cookie(req, SESSION) ?? '');

  function login(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method !== 'GET') return reply(res, 405, 'GET required');
    if ((req.headers['sec-fetch-mode'] !== undefined || req.headers['sec-fetch-dest'] !== undefined) &&
        !isDocumentNavigation(req)) return reply(res, 401, 'Document sign-in required');
    sweep();
    if (pending.size >= MAX_SESSIONS || sessions.size >= MAX_SESSIONS) return reply(res, 429, 'Try later');
    const actingAs = url.searchParams.get('actingAs') ?? undefined;
    if (actingAs !== undefined && !didPattern.test(actingAs)) return reply(res, 400, 'Invalid acting identity');
    const state = hex();
    pending.set(state, { expires: Date.now() + STATE_MS, actingAs });
    const destination = new URL('/auth/authorize', config.kernelBaseUrl);
    destination.searchParams.set('app_id', config.appId);
    destination.searchParams.set('scopes', 'identity:read');
    destination.searchParams.set('state', state);
    reply(res, 302, 'Sign in with Imajin', { Location: destination.href, 'Set-Cookie': setCookie(STATE, state, 300) });
  }

  async function callback(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method !== 'GET') return reply(res, 405, 'GET required');
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    const binding = pending.get(state ?? '');
    if (!binding || binding.expires <= Date.now() || !matchesSignInState(state, cookie(req, STATE)) ||
        !code || !/^[a-f0-9]{64}$/.test(code)) return refuseCallback(res);
    pending.delete(state!);
    const exchanged = await exchangeAppSignInCode({
      authUrl: config.kernelBaseUrl, appDid: config.agentDid, code, state: state!,
      sign: dependencies.sign, fetchImpl,
    });
    const session = { token: exchanged.token, actingAs: binding.actingAs, expires: Date.now() + SESSION_MS };
    if (!await authorize(session)) return refuseCallback(res);
    sweep();
    if (sessions.size >= MAX_SESSIONS) return refuseCallback(res);
    const id = hex();
    sessions.set(id, session);
    reply(res, 302, 'Control UI', {
      Location: '/', 'Set-Cookie': [setCookie(STATE, '', 0), setCookie(SESSION, id, 600)],
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = requestUrl(req);
    if (url.pathname === '/_imajin/login') return login(req, res, url);
    if (url.pathname === '/_imajin/callback') return callback(req, res, url).catch(() => refuseCallback(res));
    if (url.pathname === '/_imajin/refused') return reply(res, 403, 'Control UI access refused');
    if (!['GET', 'HEAD'].includes(req.method ?? '') && req.headers.origin !== config.publicOrigin) {
      return reply(res, 403, 'Origin refused');
    }
    const session = sessionFor(req);
    if (!session) {
      return isDocumentNavigation(req)
        ? reply(res, 302, 'Sign in with Imajin', { Location: '/_imajin/login' })
        : reply(res, 401, 'Sign in with Imajin');
    }
    const did = await authorize(session);
    if (!did) return reply(res, 403, 'Control UI access refused');
    const upstream = requestGateway(gatewayTarget(req.url, config.gatewayPort), config.gatewayPort, {
      method: req.method, headers: gatewayHeaders(req, config, did),
    }, incoming => {
      res.writeHead(incoming.statusCode ?? 502, responseHeaders(incoming.headers));
      incoming.pipe(res);
      incoming.on('error', () => res.destroy());
    });
    upstream.on('error', () => { if (!res.headersSent) reply(res, 502, 'Gateway unavailable'); else res.destroy(); });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }

  const server = createServer((req, res) => {
    req.on('error', () => res.destroy());
    res.on('error', () => req.destroy());
    handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 503, 'Control UI unavailable'); else res.destroy();
    });
  });

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    requestUrl(req);
    if (req.headers.origin !== config.publicOrigin) throw new Error('Origin refused');
    const session = sessionFor(req);
    const did = session && await authorize(session);
    if (!session || !did) throw new Error('Access refused');
    if (socket.destroyed) return;
    const upstream = requestGateway(gatewayTarget(req.url, config.gatewayPort), config.gatewayPort, {
      headers: { ...gatewayHeaders(req, config, did), Connection: 'Upgrade', Upgrade: 'websocket' },
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.on('response', () => socket.destroy());
    upstream.on('upgrade', (response, peer, peerHead) => {
      if (socket.destroyed) { peer.destroy(); return; }
      connections.add(socket);
      const headers = { ...responseHeaders(response.headers), Connection: 'Upgrade', Upgrade: 'websocket' };
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n\r\n`);
      if (peerHead.length) socket.write(peerHead);
      if (head.length) peer.write(head);
      socket.pipe(peer).pipe(socket);
      watchConnection(socket, peer, () => authorize(session), did, dependencies.recheckMs ?? RECHECK_MS);
      socket.on('close', () => connections.delete(socket));
    });
    upstream.end();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    upgrade(req, socket, head).catch(() => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  });
  return {
    server,
    listen: () => server.listen(config.port, '127.0.0.1'),
    close: () => {
      for (const connection of connections) {
        connection.destroy();
      }
      server.close();
    },
  };
}

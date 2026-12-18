import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL, URL, URLSearchParams } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { hasLocalPeerUid } from './local-peer.mjs';

const UPSTREAM_PROTOCOLS = new Set(['http:']);
const UPSTREAM_HOSTS = new Set(['127.0.0.1']);

/** api_host preserves github.com context, but sends REST /... and GraphQL /graphql. */
export function passthroughPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') ||
      /[\s\\#]/u.test(path)) return null;
  try {
    const decoded = decodeURIComponent(path.split('?')[0]);
    if (decoded.startsWith('//') || decoded.includes('\\') || /\p{Cc}/u.test(decoded) ||
        decoded.split('/').some(segment => segment === '.' || segment === '..')) return null;
  } catch {
    return null;
  }
  if (path === '/graphql' || path.startsWith('/graphql?')) return `/api${path}`;
  if (path.startsWith('/api/v3/') || path === '/api/graphql' ||
      path.startsWith('/api/graphql?') || path.startsWith('/github/git/')) return path;
  return `/api/v3${path}`;
}

export function configuredAgentUid(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim()) ||
      !Number.isSafeInteger(Number(value))) throw new Error('GitHub box agent UID unavailable');
  return Number(value);
}

function fail(res, status, message = 'GitHub box passthrough unavailable; direct fallback is disabled') {
  if (res.headersSent) res.destroy();
  else {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ message }));
  }
}

function forwardToPassthrough(req, res, path, origin) {
  // Request data is encoded as components, never parsed as a destination.
  const target = new URL(origin);
  const separator = path.indexOf('?');
  const pathname = separator < 0 ? path : path.slice(0, separator);
  const query = separator < 0 ? '' : path.slice(separator + 1);
  target.pathname = pathname.split('/').map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/');
  target.search = [...new URLSearchParams(query)]
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');
  if (UPSTREAM_PROTOCOLS.has(target.protocol) && UPSTREAM_HOSTS.has(target.hostname) &&
      target.origin === origin && !target.username && !target.password &&
      (target.pathname === '/api/graphql' || target.pathname.startsWith('/api/v3/') ||
       target.pathname.startsWith('/github/git/'))) {
    // Deliberately enumerate headers. Never relay Host, cookies, proxy auth or hop-by-hop headers.
    const headers = {};
    for (const name of ['authorization', 'content-type', 'accept', 'git-protocol',
      'x-acting-as', 'x-acting-for', 'x-imajin-grant-id']) {
      if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
    }
    const upstream = request(target, { method: req.method, headers }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.resume();
        fail(res, 502);
        return;
      }
      res.writeHead(response.statusCode ?? 502, {
        'content-type': response.headers['content-type'] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        ...(typeof response.headers['x-imajin-request-id'] === 'string' &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(response.headers['x-imajin-request-id'])
          ? { 'x-imajin-request-id': response.headers['x-imajin-request-id'] } : {}),
      });
      response.on('error', () => fail(res, 502));
      response.pipe(res);
    });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => fail(res, 502));
    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  } else {
    req.resume();
    fail(res, 400, 'Rejected GitHub box target: upstream URL is outside the loopback allowlist');
  }
}

/** The configurable port cannot change the allowlisted protocol or hostname. */
export function passthroughOrigin(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback passthrough port');
  const origin = new URL('http://127.0.0.1:8787');
  origin.port = String(port);
  return origin.origin;
}

/** Transport only: no credential storage, minting, identity selection or external destination. */
export function createGithubTlsServer(tls, port = 8787, agentUid = process.getuid?.()) {
  const origin = passthroughOrigin(port);
  return createServer({ ...tls, minVersion: 'TLSv1.2' }, async (req, res) => {
    if (!await hasLocalPeerUid(req.socket, [agentUid])) {
      req.resume();
      fail(res, 403, 'GitHub box local user refused');
      return;
    }
    const path = passthroughPath(req.url ?? '/');
    const authority = req.socket.localPort === 443
      ? req.socket.localAddress : `${req.socket.localAddress}:${req.socket.localPort}`;
    if (!path || req.method === 'CONNECT' ||
        (req.headers.host !== authority && req.headers.host !== `${req.socket.localAddress}:${req.socket.localPort}`)) {
      req.resume();
      fail(res, 400, 'Rejected GitHub box target: request host and path must match the loopback allowlist');
      return;
    }
    forwardToPassthrough(req, res, path, origin);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = createGithubTlsServer({
      cert: readFileSync('/etc/imajin/github-box/tls.crt'),
      key: readFileSync('/etc/imajin/github-box/tls.key'),
    }, 8787, configuredAgentUid(readFileSync('/etc/imajin/github-box/agent-uid', 'utf8')));
    server.on('error', () => {
      console.error('GitHub box TLS listener unavailable');
      process.exitCode = 1;
    });
    server.listen(443, '127.0.0.2');
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
      server.close();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  } catch {
    console.error('GitHub box TLS configuration unavailable');
    process.exitCode = 1;
  }
}

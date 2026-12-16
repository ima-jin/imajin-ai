import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';

const UPSTREAM_PROTOCOLS = ['http:'];
const UPSTREAM_HOSTS = ['127.0.0.1'];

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

function fail(res, status, message = 'GitHub box passthrough unavailable; direct fallback is disabled') {
  if (res.headersSent) res.destroy();
  else {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ message }));
  }
}

function forwardToPassthrough(req, res, target) {
  if (UPSTREAM_PROTOCOLS.includes(target.protocol) && UPSTREAM_HOSTS.includes(target.hostname)) {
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
export function createGithubTlsServer(tls, port = 8787) {
  const origin = passthroughOrigin(port);
  return createServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => {
    const path = passthroughPath(req.url ?? '/');
    const authority = req.socket.localPort === 443
      ? req.socket.localAddress : `${req.socket.localAddress}:${req.socket.localPort}`;
    if (!path || req.method === 'CONNECT' ||
        (req.headers.host !== authority && req.headers.host !== `${req.socket.localAddress}:${req.socket.localPort}`)) {
      req.resume();
      fail(res, 400, 'Rejected GitHub box target: request host and path must match the loopback allowlist');
      return;
    }
    const target = new URL(path, origin);
    // Validate the parsed URL at the network boundary, not just the raw path.
    // Incoming Host and absolute/network-path references can never select an origin.
    if (target.origin !== origin ||
        target.username || target.password ||
        !['/api/v3/', '/api/graphql', '/github/git/'].some(prefix => target.pathname.startsWith(prefix))) {
      req.resume();
      fail(res, 400, 'Rejected GitHub box target: upstream URL is outside the loopback allowlist');
      return;
    }
    forwardToPassthrough(req, res, target);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = createGithubTlsServer({
      cert: readFileSync('/etc/imajin/github-box/tls.crt'),
      key: readFileSync('/etc/imajin/github-box/tls.key'),
    });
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

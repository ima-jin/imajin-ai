import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';

/** api_host preserves github.com context, but sends REST /... and GraphQL /graphql. */
export function passthroughPath(path) {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  if (path === '/graphql' || path.startsWith('/graphql?')) return `/api${path}`;
  if (path.startsWith('/api/v3/') || path === '/api/graphql' ||
      path.startsWith('/api/graphql?') || path.startsWith('/github/git/')) return path;
  return `/api/v3${path}`;
}

function fail(res, status) {
  if (res.headersSent) res.destroy();
  else {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ message: 'GitHub box passthrough unavailable; direct fallback is disabled' }));
  }
}

/** Transport only: no credential storage, minting, identity selection or external destination. */
export function createGithubTlsServer(tls, port = 8787) {
  return createServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => {
    const path = passthroughPath(req.url ?? '/');
    if (!path || req.method === 'CONNECT') {
      req.resume();
      fail(res, 400);
      return;
    }
    // Deliberately enumerate headers. Never relay Host, cookies, proxy auth or hop-by-hop headers.
    const headers = {};
    for (const name of ['authorization', 'content-type', 'accept', 'git-protocol',
      'x-acting-as', 'x-acting-for', 'x-imajin-grant-id']) {
      if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
    }
    const upstream = request({ hostname: '127.0.0.1', port, path, method: req.method, headers }, response => {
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

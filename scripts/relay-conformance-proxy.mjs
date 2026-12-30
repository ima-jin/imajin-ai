import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The upstream suite mixes explicit relay-local proof targets with targets
 * taken from its request URL. Give it a root URL, forwarding unchanged proof
 * bytes to our documented /relay mount. Never resign or reinterpret proofs.
 */
export function createConformanceProxy(target) {
  const base = new URL(target);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Conformance target must be an HTTP(S) relay base URL without credentials, query or fragment');
  }
  const prefix = base.pathname.replace(/\/$/, '');
  const send = base.protocol === 'https:' ? httpsRequest : httpRequest;
  return createServer((incoming, outgoing) => {
    const upstream = send({
      protocol: base.protocol, hostname: base.hostname, port: base.port,
      method: incoming.method, path: `${prefix}${incoming.url}`,
      headers: { ...incoming.headers, host: base.host },
    }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.on('aborted', () => upstream.destroy());
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.env.CONFORMANCE_TARGET_URL;
  if (!target || !process.env.CONFORMANCE_PROXY_ENV) throw new Error('Conformance target and env output file are required');
  const proxy = createConformanceProxy(target);
  proxy.listen(0, '127.0.0.1', () => {
    appendFileSync(process.env.CONFORMANCE_PROXY_ENV,
      `RELAY_URL=http://127.0.0.1:${proxy.address().port}\nRELAY_AUTHORITY=${new URL(target).host}\n`);
  });
}

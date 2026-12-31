import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const REQUEST_HEADERS = ['content-type', 'content-length', 'accept', 'authorization', 'x-credential'];
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-encoding', 'cache-control', 'etag', 'retry-after', 'www-authenticate'];

function allowedHeaders(source, names) {
  const headers = Object.create(null);
  for (const name of names) {
    if (Object.hasOwn(source, name)) headers[name] = source[name];
  }
  return headers;
}

function resolveRequestTarget(requestTarget, base) {
  if (typeof requestTarget !== 'string' || !requestTarget.startsWith('/') || requestTarget.startsWith('//')) return null;
  try {
    const resolved = new URL(requestTarget, base);
    // Reject normalization of signed targets as well as encoded traversal.
    const segments = decodeURIComponent(requestTarget.split('?')[0]).split('/');
    if (resolved.origin !== base.origin || requestTarget.includes('#')
      || segments.some(segment => segment === '.' || segment === '..' || segment.includes('\\'))) return null;
    return resolved;
  } catch {
    return null;
  }
}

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
    const requestTarget = incoming.url ?? '';
    // Only visible RFC 3986 origin-form bytes; browsers/clients must encode
    // spaces, non-ASCII and delimiters rather than have this proxy normalize them.
    if (!/^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/.test(requestTarget)) {
      outgoing.writeHead(400);
      outgoing.end();
      return;
    }
    const resolved = resolveRequestTarget(requestTarget, base);
    if (!resolved) {
      outgoing.writeHead(400);
      outgoing.end();
      return;
    }
    const headers = allowedHeaders(incoming.headers, REQUEST_HEADERS);
    headers.host = base.host;
    // URL setters cannot reinterpret a path/query as a protocol or authority.
    const destination = new URL(base);
    destination.pathname = `${prefix}${resolved.pathname}`;
    destination.search = resolved.search;
    const upstream = send(destination, { method: incoming.method, headers }, response => {
      // No Location or Set-Cookie forwarding: this transport cannot redirect
      // the suite to another origin or establish a session on its behalf.
      outgoing.writeHead(response.statusCode ?? 502, allowedHeaders(response.headers, RESPONSE_HEADERS));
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

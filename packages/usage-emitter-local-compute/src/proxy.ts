import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { pipeline, Transform } from 'node:stream';
import { isComputeRequest, mapObservation, ResponseMeter, sourceFor, type ComputeRow, type Host, type Service } from './mapper';

export interface Endpoint {
  service: Service;
  upstreamPort: number;
  listenPort: number;
}

/** All ingress and upstream sockets stay on the box, behind existing service auth. */
export const ENDPOINTS: Record<Host, readonly Endpoint[]> = {
  gx10: [
    { service: 'vllm', upstreamPort: 8000, listenPort: 18000 },
    { service: 'bge-m3', upstreamPort: 8001, listenPort: 18001 },
    { service: 'reranker', upstreamPort: 8002, listenPort: 18002 },
    { service: 'corpus', upstreamPort: 8003, listenPort: 18003 },
  ],
  'imajin-ml': [
    { service: 'whisper', upstreamPort: 8765, listenPort: 18765 },
    { service: 'ollama', upstreamPort: 11434, listenPort: 21434 },
  ],
};

function endToEndHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result = { ...headers };
  const connection = headers.connection?.split(',').map((name) => name.trim().toLowerCase()) ?? [];
  for (const name of [...connection, 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']) {
    delete result[name];
  }
  return result;
}

/** The caller's run is correlation only, never an issuer/acting identity override. */
export function readSessionId(headers: IncomingHttpHeaders): string | undefined {
  const value = headers['x-imajin-session'] ?? headers['x-session-id'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 256) {
    throw new Error('Invalid session ID');
  }
  return value;
}

export function createComputeProxy(options: {
  host: Host;
  endpoint: Endpoint;
  append: (row: ComputeRow) => void;
  warn: () => void;
}) {
  const { host, endpoint, append, warn } = options;
  sourceFor(host, endpoint.service);
  return createServer((req, res) => {
    let sessionId: string | undefined;
    try {
      sessionId = readSessionId(req.headers);
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error('Invalid request path');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const eligible = isComputeRequest(endpoint.service, req.method ?? '', req.url);
    const requestId = randomUUID();
    const upstream = httpRequest({
      hostname: '127.0.0.1',
      port: endpoint.upstreamPort,
      path: req.url,
      method: req.method,
      headers: {
        ...endToEndHeaders(req.headers),
        host: `127.0.0.1:${endpoint.upstreamPort}`,
        'accept-encoding': 'identity',
      },
    }, (response) => {
      const contentType = response.headers['content-type'] ?? '';
      const meter = new ResponseMeter(contentType.includes('event-stream') || contentType.includes('ndjson'));
      const successful = eligible && response.statusCode !== undefined
        && response.statusCode >= 200 && response.statusCode < 300;
      res.writeHead(response.statusCode ?? 502, endToEndHeaders(response.headers));
      const observer = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          if (successful) meter.push(chunk);
          callback(null, chunk);
        },
      });
      pipeline(response, observer, res, (error) => {
        if (error || !successful) return;
        try {
          append(mapObservation({
            host, service: endpoint.service, requestId,
            timestamp: new Date().toISOString(), sessionId,
          }, meter.finish()));
        } catch {
          warn();
        }
      });
    });
    upstream.setTimeout(30 * 60_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on('aborted', () => upstream.destroy());
    req.on('error', () => upstream.destroy());
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
}

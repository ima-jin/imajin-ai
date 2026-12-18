import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { pluginGithubCredential } from './github-channel.js';
import { createLogger } from './logger.js';
import { stripTrailingSlashes } from './url-utils.js';
import type { ProxyConfig } from './types.js';

const log = createLogger('github-messenger');

function reject(res: ServerResponse, status: number): void {
  res.writeHead(status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  const messages: Record<number, string> = {
    401: 'GitHub plugin token unavailable, expired or refused; local user authorization required',
    403: 'GitHub proxy denied: a live GitHub grant bound to one stored PAT is required',
    409: 'GitHub proxy requires X-Acting-For or X-Imajin-Grant-Id to select one PAT binding',
  };
  res.end(messages[status] ?? 'Git request rejected');
}

function gitHeaders(req: IncomingMessage, token: string): Headers {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  for (const name of ['content-type', 'accept', 'git-protocol', 'x-acting-for', 'x-acting-as', 'x-imajin-grant-id']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return headers;
}

/** Agent mode only; no host principal, minting, retries or direct GitHub fallback. */
async function forwardGithubRequest(
  config: Pick<ProxyConfig, 'kernelBaseUrl' | 'kernelTimeoutMs' | 'githubChannel'>,
  req: IncomingMessage, res: ServerResponse,
  api: boolean,
): Promise<void> {
  const controller = new AbortController();
  const requestId = randomUUID();
  res.setHeader('X-Imajin-Request-Id', requestId);
  res.once('close', () => log.info({
    requestId, outcome: res.writableFinished ? res.statusCode : 'disconnected',
  }, 'GitHub messenger request'));
  const disconnected = () => controller.abort();
  res.once('close', disconnected);
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!api && req.method !== 'GET' && req.method !== 'POST') {
      req.resume();
      reject(res, 400);
      return;
    }
    let token: string;
    try {
      token = await pluginGithubCredential(config.githubChannel, req);
    } catch {
      req.resume();
      reject(res, 401);
      return;
    }
    // Incoming Authorization (including the inert gh placeholder) is never authority.
    const headers = gitHeaders(req, token);
    headers.set('X-Imajin-Request-Id', requestId);
    const path = api ? apiPath(url.pathname) : url.pathname;
    const upstream = await fetch(`${stripTrailingSlashes(config.kernelBaseUrl)}${path}${url.search}`, {
      method: req.method, headers, redirect: 'manual',
      body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : Readable.toWeb(req),
      duplex: 'half',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(config.kernelTimeoutMs, 120_000))]),
    } as RequestInit);
    if (upstream.headers.get('X-Imajin-Fallback') === 'skipped-size') {
      res.setHeader('X-Imajin-Fallback', 'skipped-size');
    }
    await (api ? apiResponse : gitResponse)(res, upstream);
  } catch {
    // Never route credential-bearing network/stream errors to the server's general logger.
    if (res.headersSent) res.destroy();
    else reject(res, 502);
  } finally {
    res.off('close', disconnected);
    controller.abort();
  }
}

async function apiResponse(res: ServerResponse, upstream: Response): Promise<void> {
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    reject(res, 502);
    return;
  }
  const type = upstream.headers.get('content-type')?.split(';')[0];
  res.writeHead(upstream.status, {
    'Content-Type': type === 'application/json' ? type : 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res);
  else res.end();
}

async function gitResponse(res: ServerResponse, upstream: Response): Promise<void> {
  if (upstream.status !== 200) {
    await upstream.body?.cancel();
    reject(res, [400, 401, 403, 404, 409].includes(upstream.status) ? upstream.status : 502);
    return;
  }
  const contentType = upstream.headers.get('content-type');
  if (!upstream.body || ![
    'application/x-git-upload-pack-advertisement', 'application/x-git-upload-pack-result',
    'application/x-git-receive-pack-advertisement', 'application/x-git-receive-pack-result',
  ].includes(contentType ?? '')) {
    await upstream.body?.cancel();
    reject(res, 502);
    return;
  }
  res.writeHead(200, { 'Content-Type': contentType!, 'Cache-Control': 'no-store' });
  await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res);
}

function apiPath(path: string): string {
  if (path === '/api/graphql') return '/github/proxy/graphql';
  if (path.startsWith('/api/v3/')) return `/github/proxy/${path.slice('/api/v3/'.length)}`;
  return path;
}

export function forwardGitRequest(
  config: Pick<ProxyConfig, 'kernelBaseUrl' | 'kernelTimeoutMs'>,
  req: IncomingMessage, res: ServerResponse,
): Promise<void> {
  return forwardGithubRequest(config, req, res, false);
}

export function forwardGithubApiRequest(
  config: Pick<ProxyConfig, 'kernelBaseUrl' | 'kernelTimeoutMs'>,
  req: IncomingMessage, res: ServerResponse,
): Promise<void> {
  return forwardGithubRequest(config, req, res, true);
}

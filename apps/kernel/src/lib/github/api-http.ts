import { guardedBody, gitError } from './git-http';

export interface GithubApiTarget {
  path: string;
  repo: string | null;
  operation: string;
  requestHash?: string;
}

/** The origin is never caller-selected. Paths and methods are not permission filters. */
export function githubApiTarget(request: Request): GithubApiTarget | Response {
  const url = new URL(request.url);
  const prefix = '/github/proxy/';
  if (!url.pathname.startsWith(prefix)) return gitError(400);
  const path = url.pathname.slice(prefix.length);
  if (!path || path.startsWith('/') || path.includes('\\')) return gitError(400);
  const repo = /^repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
  return {
    path: `/${path}${url.search}`, repo: repo ? `${repo[1]}/${repo[2]}` : null,
    operation: `${request.method} /${path}`,
  };
}

/** No redirect, cookie, challenge, raw error or credential reflection leaves custody. */
export async function fetchGithubApi(request: Request, target: GithubApiTarget, token: string): Promise<Response> {
  try {
    const headers = new Headers({
      Authorization: `Bearer ${token}`, Accept: request.headers.get('accept') ?? 'application/vnd.github+json',
      'User-Agent': 'imajin-github-proxy', 'X-GitHub-Api-Version': '2022-11-28', 'Accept-Encoding': 'identity',
    });
    const contentType = request.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    const upstream = await fetch(`https://api.github.com${target.path}`, {
      method: request.method, headers, body: request.body, duplex: 'half',
      redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
    } as RequestInit);
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      return gitError(502);
    }
    const type = upstream.headers.get('content-type')?.split(';')[0];
    return new Response(upstream.body ? guardedBody(upstream.body, [
      token, Buffer.from(token).toString('base64'), Buffer.from(`x-access-token:${token}`).toString('base64'),
    ]) : null, {
      status: upstream.status,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': type === 'application/json' ? type : 'application/octet-stream' },
    });
  } catch {
    return gitError(502);
  }
}

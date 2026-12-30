/** Git smart HTTP only. No redirects, upstream errors, or upstream headers escape. */
export interface GitReadTarget {
  repo: string;
  suffix: 'info/refs?service=git-upload-pack' | 'git-upload-pack'
    | 'info/refs?service=git-receive-pack' | 'git-receive-pack';
  contentType: string;
}

export function gitReadTarget(request: Request): GitReadTarget | Response {
  const url = new URL(request.url);
  const match = /^\/github\/git\/([a-zA-Z0-9-]{1,39})\/([a-zA-Z0-9_.-]{1,100})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
  if (!match || match[1].startsWith('-') || match[1].endsWith('-')
    || match[2] === '.' || match[2] === '..' || match[2].includes('..')) return gitError(400);
  const repo = `${match[1]}/${match[2]}`;
  if (match[3] === 'info/refs') {
    if (request.method !== 'GET'
      || !['?service=git-upload-pack', '?service=git-receive-pack'].includes(url.search)) return gitError(400);
    const service = url.searchParams.get('service') as 'git-upload-pack' | 'git-receive-pack';
    return { repo, suffix: `info/refs?service=${service}`, contentType: `application/x-${service}-advertisement` };
  }
  const service = match[3] as 'git-upload-pack' | 'git-receive-pack';
  if (request.method !== 'POST' || url.search !== ''
    || request.headers.get('content-type') !== `application/x-${service}-request`) return gitError(400);
  return { repo, suffix: service, contentType: `application/x-${service}-result` };
}

export function gitError(status: number): Response {
  const messages: Record<number, string> = {
    401: 'GitHub proxy requires a live agent credential with the requested scope',
    403: 'GitHub proxy denied: neither the bound employee connection nor the org installation permits this request',
    404: 'Not found',
    409: 'GitHub proxy requires X-Acting-For or X-Imajin-Grant-Id to select one PAT binding',
  };
  return new Response(messages[status] ?? 'Git request rejected', {
    status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
  });
}

/** Retain only a credential-sized tail; detect reflections even across chunk boundaries. */
export function guardedBody(body: ReadableStream<Uint8Array>, credentials: readonly string[]): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const needles = credentials.map(value => Buffer.from(value));
  const tailSize = Math.max(...needles.map(value => value.length)) - 1;
  let pending = Buffer.alloc(0);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // A pull that emits nothing may not be called again: fill the guard
        // window (or reach EOF) before yielding to downstream backpressure.
        while (true) {
          const { value, done } = await reader.read();
          pending = Buffer.concat([pending, Buffer.from(value ?? [])]);
          if (needles.some(needle => pending.includes(needle))) {
            await reader.cancel();
            controller.error(new Error('Git upstream stream rejected'));
            return;
          }
          const ready = done ? pending.length : Math.max(0, pending.length - tailSize);
          if (ready > 0) {
            controller.enqueue(pending.subarray(0, ready));
            pending = pending.subarray(ready);
          }
          if (done) controller.close();
          if (done || ready > 0) return;
        }
      } catch {
        controller.error(new Error('Git upstream stream unavailable'));
      }
    },
    async cancel() { await reader.cancel().catch(() => undefined); },
  });
}

/** Called only inside the connector, after its unchanged requireGrantAndToken gate. */
export async function fetchGitRead(request: Request, target: GitReadTarget, token: string): Promise<Response> {
  const encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
  const headers = new Headers({
    Authorization: `Basic ${encoded}`,
    'User-Agent': 'imajin-git-read',
    Accept: target.contentType,
    'Accept-Encoding': 'identity',
  });
  if (request.method === 'POST') headers.set('Content-Type', `application/x-${target.suffix}-request`);
  const protocol = request.headers.get('git-protocol');
  if (protocol === 'version=2') headers.set('Git-Protocol', protocol);
  try {
    const upstream = await fetch(`https://github.com/${target.repo}.git/${target.suffix}`, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? request.body : undefined,
      duplex: 'half',
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
      cache: 'no-store',
    } as RequestInit);
    if (upstream.status === 403) {
      await upstream.body?.cancel();
      return new Response('GitHub refused the bound PAT', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    if (upstream.status !== 200 || upstream.headers.get('content-type')?.split(';')[0] !== target.contentType) {
      await upstream.body?.cancel();
      return gitError([401, 403, 404].includes(upstream.status) ? 404 : 502);
    }
    if (!upstream.body) return gitError(502);
    return new Response(guardedBody(upstream.body, [token, Buffer.from(token).toString('base64'), encoded]), {
      headers: { 'Content-Type': target.contentType, 'Cache-Control': 'no-store' },
    });
  } catch {
    return gitError(502);
  }
}

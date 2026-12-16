import type { GitAuthority } from './git-authority';
import { gitError } from './git-http';

export class GithubConnectionUnavailable extends Error {
  constructor(message = 'github_bound_connection_unavailable') { super(message); }
}

const MAX_REPLAY_BYTES = 8 * 1024 * 1024;

/** Read once, bounded, before either attempt. Never tee an unbounded pack upload. */
async function replayRequest(request: Request): Promise<Request | Response> {
  if (!request.body) return new Request(request);
  const reader = request.body.getReader();
  const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);
  const abort = () => { void reader.cancel().catch(() => undefined); };
  timeout.addEventListener('abort', abort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (timeout.aborted) {
      await reader.cancel();
      return gitError(408);
    }
    while (true) {
      const { done, value } = await reader.read();
      if (timeout.aborted) return gitError(408);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPLAY_BYTES) {
        await reader.cancel();
        return new Response('Layered GitHub requests are limited to 8 MiB; pin one grant for larger uploads', { status: 413 });
      }
      chunks.push(value);
    }
    return new Request(request.url, {
      method: request.method, headers: request.headers, body: Buffer.concat(chunks),
      signal: request.signal, duplex: 'half',
    } as RequestInit);
  } finally {
    timeout.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Only an explicit authorization refusal can advance to the already-authorized org layer. */
export async function proxyLayers(
  authority: GitAuthority, request: Request,
  serve: (authority: GitAuthority, request: Request) => Promise<Response>,
): Promise<Response> {
  const { fallback, ...first } = authority;
  const selected = { ...first, layer: first.layer ?? 'employee-connection' as const };
  if (!fallback) return serve(selected, request);
  const buffered = await replayRequest(request);
  if (buffered instanceof Response) return buffered;
  const retry = buffered.clone();
  let response: Response;
  try {
    try { response = await serve(selected, buffered); } catch (error) {
      if (!(error instanceof GithubConnectionUnavailable)) throw error;
      response = gitError(403);
    }
    if (![401, 403, 404].includes(response.status)) return response;
    await response.body?.cancel();
    // A second request may not recursively introduce a third credential.
    const org = { ...fallback };
    delete org.fallback;
    return await serve(org, retry);
  } finally {
    if (!retry.bodyUsed) void retry.body?.cancel().catch(() => undefined);
  }
}

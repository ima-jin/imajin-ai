import type { GitAuthority } from './git-authority';
import { gitError } from './git-http';
import { isReadOnlyGraphql, isReplayableDenial } from './fallback-denial';

export type FallbackDisposition = 'none' | 'replayed-org' | 'skipped-size';
export class GithubConnectionUnavailable extends Error {
  constructor(message = 'github_bound_connection_unavailable') { super(message); }
}
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
interface ReplayRequest { employee: Request; retry?: Request; readOnly: boolean }

function withBody(request: Request, body: BodyInit): Request {
  return new Request(request.url, {
    method: request.method, headers: request.headers, body, signal: request.signal, duplex: 'half',
  } as RequestInit);
}

/** Prefix + remaining reader, not an unbounded tee. Oversized uploads still reach the employee. */
function remainingBody(chunks: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) { controller.enqueue(chunks[index++]); return; }
      try {
        const { done, value } = await reader.read();
        if (done) { reader.releaseLock(); controller.close(); }
        else controller.enqueue(value);
      } catch { controller.error(new Error('GitHub request stream unavailable')); }
    },
    async cancel() { await reader.cancel().catch(() => undefined); reader.releaseLock(); },
  });
}

/** Buffer at most the replay budget; do not reject a larger employee-only operation. */
async function replayRequest(request: Request): Promise<ReplayRequest | Response> {
  if (!request.body) return { employee: request, retry: new Request(request), readOnly: false };
  const reader = request.body.getReader();
  const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);
  const abort = () => { void reader.cancel().catch(() => undefined); };
  timeout.addEventListener('abort', abort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let streaming = false;
  try {
    if (timeout.aborted) { await reader.cancel(); return gitError(408); }
    while (true) {
      const { done, value } = await reader.read();
      if (timeout.aborted) return gitError(408);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > MAX_REPLAY_BYTES) {
        streaming = true;
        return { employee: withBody(request, remainingBody(chunks, reader)), readOnly: false };
      }
    }
    const body = Buffer.concat(chunks);
    return { employee: withBody(request, body), retry: withBody(request, body), readOnly: isReadOnlyGraphql(body) };
  } finally {
    timeout.removeEventListener('abort', abort);
    if (!streaming) reader.releaseLock();
  }
}

async function employeeAttempt(
  serve: Serve, authority: GitAuthority, request: Request, disposition: FallbackDisposition,
): Promise<Response> {
  try { return await serve(authority, request, disposition); } catch (error) {
    if (!(error instanceof GithubConnectionUnavailable)) throw error;
    return gitError(403);
  }
}
type Serve = (authority: GitAuthority, request: Request, fallback: FallbackDisposition) => Promise<Response>;

/** Retry only a side-effect-free denial through the independently authorized org layer. */
export async function proxyLayers(authority: GitAuthority, request: Request, serve: Serve): Promise<Response> {
  const { fallback, ...first } = authority;
  const selected = { ...first, layer: first.layer ?? 'employee-connection' as const };
  if (!fallback) return serve(selected, request, 'none');
  const buffered = await replayRequest(request);
  if (buffered instanceof Response) return buffered;
  const { employee, retry, readOnly } = buffered;
  try {
    const response = await employeeAttempt(serve, selected, employee, retry ? 'none' : 'skipped-size');
    if (!retry) {
      const headers = new Headers(response.headers);
      headers.set('X-Imajin-Fallback', 'skipped-size');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    const graphql = new URL(request.url).pathname === '/github/proxy/graphql';
    if (!await isReplayableDenial(response, graphql, readOnly)) return response;
    await response.body?.cancel();
    const org = { ...fallback };
    delete org.fallback;
    return await serve(org, retry, 'replayed-org');
  } finally {
    if (retry && !retry.bodyUsed) void retry.body?.cancel().catch(() => undefined);
    if (!employee.bodyUsed) void employee.body?.cancel().catch(() => undefined);
  }
}

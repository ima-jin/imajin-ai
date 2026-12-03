import { NextResponse, type NextRequest } from 'next/server';
import { getClientIP, rateLimit } from '@imajin/config';
import { corpusServiceUrl } from '@/src/lib/kernel/corpus-http';

export const dynamic = 'force-dynamic';

/** No human auth or credentials are forwarded: the daemon verifies GitHub HMAC. */
export async function POST(request: NextRequest) {
  const limit = rateLimit(`corpus:webhook:${getClientIP(request)}`, 120, 60_000);
  if (limit.limited) return NextResponse.json({ error: 'Too many deliveries' }, { status: 429 });
  try {
    const upstream = await fetch(`${corpusServiceUrl()}/corpus/webhooks/github`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': request.headers.get('X-Hub-Signature-256') ?? '',
        'X-GitHub-Event': request.headers.get('X-GitHub-Event') ?? '',
      },
      // Stream exact bytes. Express enforces the actual 2 MiB bound, including chunked bodies.
      body: request.body,
      duplex: 'half',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    } as RequestInit & { duplex: 'half' });
    const status = [202, 400, 401, 413, 503].includes(upstream.status) ? upstream.status : 503;
    if (status !== 202) return NextResponse.json({ error: 'GitHub delivery refused' }, { status });
    const result = await upstream.json() as { matched: number };
    return NextResponse.json({ accepted: true, matched: result.matched }, { status: 202 });
  } catch {
    return NextResponse.json({ error: 'GitHub webhook unavailable' }, { status: 503 });
  }
}

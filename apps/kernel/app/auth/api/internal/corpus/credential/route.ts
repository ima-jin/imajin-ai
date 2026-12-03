import { NextResponse, NextRequest } from 'next/server';
import { requireAuth, resolveActingDid, resolveComposedBy } from '@imajin/auth';
import { authorizeCorpusOwner, resolveCorpusDid } from '@/src/lib/kernel/corpus-owner';
import { resolveCorpusGitHubCredential } from '@/src/lib/github/corpus-credential';
import { requireInternalApiKey } from '@/src/lib/auth/require-internal-api-key';

export const dynamic = 'force-dynamic';

/** Private daemon bridge: service authenticates as itself, never as a human. */
export async function POST(request: NextRequest) {
  const denied = await requireInternalApiKey(request);
  if (denied) return denied;
  const headers = new Headers();
  headers.set('Authorization', request.headers.get('X-Corpus-Service-Token') ?? '');
  const auth = await requireAuth(new NextRequest(request.url, { headers }), { service: 'auth' });
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const principal = resolveComposedBy(auth.identity) ?? resolveActingDid(auth.identity);
  let input: { source?: unknown; ownerDid?: unknown; credentialRef?: unknown };
  try {
    input = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!input || typeof input.source !== 'string' || !/^(github:[^/]+\/[^/]+|local:workspace(?:\/.*)?)$/.test(input.source)
    || typeof input.ownerDid !== 'string' || !input.ownerDid.startsWith('did:')
    || (input.source.startsWith('github:') && (typeof input.credentialRef !== 'string' || !/^github:[a-z0-9][a-z0-9_-]{0,63}$/.test(input.credentialRef)))
    || Object.keys(input).some(key => !['source', 'ownerDid', 'credentialRef'].includes(key))) {
    return NextResponse.json({ error: 'source, ownerDid and credentialRef are required' }, { status: 400 });
  }
  try {
    const ownerDid = await resolveCorpusDid(input.source, input.ownerDid, { createIfMissing: false });
    if (ownerDid !== input.ownerDid || !await authorizeCorpusOwner(principal, ownerDid, 'corpus:write')) {
      return NextResponse.json({ error: 'Owner-issued corpus:write grant required' }, { status: 403 });
    }
    const credential = input.source.startsWith('github:')
      ? await resolveCorpusGitHubCredential(ownerDid, input.source, input.credentialRef) : undefined;
    return NextResponse.json({ credential }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Corpus GitHub credential unavailable' }, { status: 503 });
  }
}

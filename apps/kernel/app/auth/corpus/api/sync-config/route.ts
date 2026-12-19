import { NextResponse, type NextRequest } from 'next/server';
import { requireAuth, resolveActingDid, resolveComposedBy } from '@imajin/auth';
import { configureCorpusSync, CorpusServiceError } from '@/src/lib/kernel/corpus-client';
import { corpusSessionContext } from '@/src/lib/kernel/corpus-call-context';

export async function POST(request: NextRequest) {
  const auth = await requireAuth(request, { service: 'auth' });
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const did = resolveComposedBy(auth.identity) ?? resolveActingDid(auth.identity);
  let body: { source?: unknown; syncIntervalMinutes?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body || typeof body.source !== 'string' || !body.source
    || typeof body.syncIntervalMinutes !== 'number' || !Number.isInteger(body.syncIntervalMinutes)
    || body.syncIntervalMinutes < 1 || body.syncIntervalMinutes > 10080
    || Object.keys(body).some(key => !['source', 'syncIntervalMinutes'].includes(key))) {
    return NextResponse.json({ error: 'source and integer syncIntervalMinutes (1–10080) are required' }, { status: 400 });
  }
  try {
    return NextResponse.json(await configureCorpusSync(did, body, ...corpusSessionContext(auth.identity)));
  } catch (error) {
    if (error instanceof CorpusServiceError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: 'Could not update sync interval' }, { status: 502 });
  }
}

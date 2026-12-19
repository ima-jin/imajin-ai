import { NextResponse, type NextRequest } from 'next/server';
import { requireAuth, resolveActingDid, resolveComposedBy } from '@imajin/auth';
import { corpusTools } from '@/src/lib/mcp/tools/corpus';
import { CorpusServiceError } from '@/src/lib/kernel/corpus-client';

export const dynamic = 'force-dynamic';

const operations = new Map([
  ['POST search', 'corpus_search'],
  ['POST load', 'corpus_load'],
  ['POST sync', 'corpus_sync'],
  ['GET status', 'corpus_status'],
  ['GET sources', 'corpus_sources_list'],
  ['POST sources', 'corpus_source_add'],
  ['DELETE source', 'corpus_source_remove'],
]);

type RouteContext = { params: Promise<{ operation: string }> };

async function handle(request: NextRequest, context: RouteContext) {
  const auth = await requireAuth(request, { service: 'auth' });
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const { operation } = await context.params;
  const name = operations.get(`${request.method} ${operation}`);
  const tool = corpusTools.find(candidate => candidate.name === name);
  if (!tool) return NextResponse.json({ error: 'Unknown corpus operation' }, { status: 404 });

  let input: unknown;
  try {
    input = request.method === 'GET'
      ? Object.fromEntries(request.nextUrl.searchParams)
      : await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return NextResponse.json({ error: 'Expected an object' }, { status: 400 });
  }
  const allowed = new Set(Object.keys(tool.inputSchema.properties as object));
  if (Object.keys(input).some(key => !allowed.has(key))) {
    return NextResponse.json({ error: 'Unknown corpus argument' }, { status: 400 });
  }
  try {
    // Keep acting identity defaults, but retain the signer for live role checks
    // and audit. Coarse agent assignment never substitutes for a scoped grant.
    const did = resolveComposedBy(auth.identity) ?? resolveActingDid(auth.identity);
    const content = await tool.handler(input as Record<string, unknown>, {
      did, appDid: 'kernel:corpus-api', scopes: new Set(),
      ...(auth.identity.actingFor ? { actingFor: auth.identity.actingFor } : {}),
      ...(auth.identity.actingAs ? { connectionCaller: { actorDid: auth.identity.id } } : {}),
    });
    return NextResponse.json(JSON.parse(content[0].text), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof CorpusServiceError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'Corpus operation unavailable' }, { status: 502 });
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;

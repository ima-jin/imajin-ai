import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, resolveActingDid } from '@imajin/auth';
import { controllersOf } from '@/src/lib/auth/agent-controllers';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { isAgentKeyProvider, mutateAgentKey, parseAgentKeyInput, readAgentKeys } from '@/src/lib/inference/agent-keys';

export const dynamic = 'force-dynamic';
interface RouteParams { params: Promise<{ did: string }> }

async function handle(request: NextRequest, { params }: RouteParams) {
  const headers = { ...corsHeaders(request), 'Cache-Control': 'private, no-store',
    Vary: 'Cookie, x-acting-as' };
  try {
    const auth = await requireAuth(request, { sessionOnly: true, service: 'auth' });
    if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status, headers });
    const { did } = await params;
    const authority = await controllersOf(did);
    if (!authority) return NextResponse.json({ error: 'Agent not found' }, { status: 404, headers });
    const principalDid = resolveActingDid(auth.identity);
    // Org act-as is a projection context, not command authority. Check the real
    // authenticated controller, exactly as the controllers lookup does.
    if (auth.identity.actingFor || !authority.controllers.has(auth.identity.id)
      || (auth.identity.actingAs && principalDid !== authority.ownerDid)) {
      return NextResponse.json({ error: 'Agent controller required' }, { status: 403, headers });
    }
    if (request.method !== 'GET') {
      const raw: unknown = await request.json().catch(() => null);
      const input = request.method === 'POST' ? parseAgentKeyInput(raw) : null;
      const provider = request.method === 'POST' ? input?.provider : removalProvider(raw);
      if (!provider) return NextResponse.json({ error: 'Invalid agent key input' }, { status: 400, headers });
      await mutateAgentKey(did, auth.identity.id, provider, input ?? undefined);
    }
    return NextResponse.json({ principalDid, ...await readAgentKeys(did, authority.ownerDid) }, {
      status: request.method === 'POST' ? 201 : 200, headers,
    });
  } catch {
    // Parser, vault, provider and driver exceptions can contain pasted material.
    return NextResponse.json({ error: 'Agent keys unavailable' }, { status: 503, headers });
  }
}

function removalProvider(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  return Object.keys(body).length === 1 && isAgentKeyProvider(body.provider) ? body.provider : null;
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';

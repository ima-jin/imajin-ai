import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { controllersOf } from '@/src/lib/auth/agent-controllers';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
interface RouteParams { params: Promise<{ did: string; controllerDid: string }> }

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireAuth(request, { service: 'auth' });
    if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status, headers });
    const { did: agentDid, controllerDid } = await params;
    const resolved = await controllersOf(agentDid);
    if (!resolved) return NextResponse.json({ error: 'Agent not found' }, { status: 404, headers });
    const { identity } = auth;
    const self = identity.id === agentDid && identity.subtype === 'agent'
      && !identity.actingAs && !identity.actingFor;
    // Verified X-Acting-For may name a controller, never merely an org member.
    // X-Acting-As does not turn an org's non-controller into an agent controller.
    const callerDid = identity.actingFor ?? identity.id;
    if (!self && !resolved.controllers.has(callerDid)) {
      return NextResponse.json({ error: 'Agent controller required' }, { status: 403, headers });
    }
    const via = resolved.controllers.get(controllerDid) ?? null;
    return NextResponse.json({ controller: via !== null, via }, { headers });
  } catch {
    return NextResponse.json({ error: 'Agent controllers unavailable' }, { status: 503, headers });
  }
}

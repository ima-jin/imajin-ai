import { NextRequest, NextResponse } from 'next/server';
import { authErrorResponse, resolveActingDid } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { agentDeletionStatus, revokeAgent, hardDeleteAgent, AgentLifecycleError } from '@/src/lib/auth/agent-lifecycle';
import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');
interface RouteParams { params: Promise<{ did: string }> }

async function manage(request: NextRequest, { params }: RouteParams, readOnly: boolean) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  const { did } = await params;
  if (!did?.startsWith('did:imajin:')) return NextResponse.json({ error: 'Invalid DID' }, { status: 400 });
  const mode = request.nextUrl.searchParams.get('mode');
  if (mode !== null && mode !== 'hard') {
    return NextResponse.json({ error: 'Unknown deletion mode' }, { status: 400 });
  }
  try {
    const ownerDid = resolveActingDid(auth.identity);
    const action = mode === 'hard' ? hardDeleteAgent : revokeAgent;
    const result = readOnly ? await agentDeletionStatus(did, ownerDid)
      : await action(did, ownerDid, auth.identity.id);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AgentLifecycleError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    log.error({ did }, '[agents] Lifecycle operation failed');
    return NextResponse.json({ error: 'Agent operation unavailable; no history was deleted' }, { status: 500 });
  }
}

/** GET exposes owner-only eligibility; DELETE retains revoke semantics unless mode=hard. */
export const GET = (request: NextRequest, context: RouteParams) => manage(request, context, true);
export const DELETE = (request: NextRequest, context: RouteParams) => manage(request, context, false);

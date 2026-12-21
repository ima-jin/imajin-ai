import { NextResponse } from 'next/server';
import { authErrorResponse, resolveActingDid } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { claimSelfOwnedAgent } from '@/src/lib/auth/agent-owner-claim';
import { InstanceError } from '@/src/lib/auth/instance-registry';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  try {
    const result = await claimSelfOwnedAgent(resolveActingDid(auth.identity), auth.identity.id, await request.json());
    return NextResponse.json(result, { status: 200, headers });
  } catch (error) {
    if (error instanceof InstanceError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof SyntaxError) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers });
    return NextResponse.json({ error: 'Owner claim unavailable' }, { status: 503, headers });
  }
}

import { NextResponse } from 'next/server';
import { authErrorResponse, resolveActingDid } from '@imajin/auth';
import { requireGrantPrincipal } from './grant-principal';
import { MintAgentIdentityError } from './agent-identity';
import { InstanceError } from './instance-registry';

/** Auth-scoped principal gate preserves the real actor and verified business context. */
export async function instanceRoute(request: Request, action: (ownerDid: string, actorDid: string) => Promise<unknown>, status = 200, ownerOnly = false) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  if (ownerOnly && !auth.identity.actingAs) {
    return NextResponse.json({ error: 'Instance not found' }, {
      status: 404, headers: { 'Cache-Control': 'private, no-store' },
    });
  }
  if (ownerOnly && auth.identity.actingAs && auth.identity.actingAsRole !== 'owner') {
    return authErrorResponse({ error: 'Instance history requires its owner', status: 403 });
  }
  try {
    return NextResponse.json(await action(resolveActingDid(auth.identity), auth.identity.id), {
      status, headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    if (error instanceof InstanceError || error instanceof MintAgentIdentityError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Cache-Control': 'private, no-store' } });
    }
    // Never include exception text: seal/storage failures may contain sensitive data.
    return NextResponse.json({ error: 'Instance operation unavailable' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } });
  }
}

export async function instanceJson(request: Request): Promise<unknown> {
  try { return await request.json(); }
  catch { throw new InstanceError('Invalid JSON', 400); }
}

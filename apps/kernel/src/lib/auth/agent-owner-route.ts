import { NextResponse } from 'next/server';
import { authErrorResponse, resolveActingDid } from '@imajin/auth';
import { requireGrantPrincipal } from './grant-principal';
import { InstanceError } from './instance-registry';

type OwnerAction = (ownerDid: string, actorDid: string, input: unknown) => Promise<unknown>;
const headers = { 'Cache-Control': 'private, no-store' };

/** Keep claim and binding on the same authenticated, non-delegated owner rail. */
export async function ownerActionResponse(request: Request, action: OwnerAction, unavailable: string) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  try {
    const result = await action(resolveActingDid(auth.identity), auth.identity.id, await request.json());
    return NextResponse.json(result, { status: 200, headers });
  } catch (error) {
    if (error instanceof InstanceError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof SyntaxError) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers });
    return NextResponse.json({ error: unavailable }, { status: 503, headers });
  }
}

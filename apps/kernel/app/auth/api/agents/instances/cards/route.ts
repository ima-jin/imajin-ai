import { NextResponse } from 'next/server';
import { authErrorResponse, resolveActingDid } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { listInstances, InstanceError } from '@/src/lib/auth/instance-registry';
import { ownerBoxCard } from '@/src/lib/cards';
import { BoxCardError, ownerBoxView } from '@/src/lib/cards/owner-box';

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) {
    const response = authErrorResponse(auth);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
  }
  try {
    const principalDid = resolveActingDid(auth.identity);
    const instances = (await listInstances(principalDid)).filter(item => item.target === 'owner-box' && item.harness === 'openclaw');
    const cards = await Promise.all(instances.map(async instance =>
      ownerBoxView(await ownerBoxCard.resolve(instance.instanceId, auth.identity))));
    return NextResponse.json({ principalDid, cards }, { headers });
  } catch (error) {
    const known = error instanceof InstanceError || error instanceof BoxCardError;
    return NextResponse.json({ error: known ? error.message : 'Box cards unavailable' },
      { status: known ? error.status : 503, headers });
  }
}

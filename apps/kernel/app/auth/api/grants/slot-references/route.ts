import { NextResponse } from 'next/server';
import { authErrorResponse } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { listSlotGrants } from '@/src/lib/kernel/slot-grants';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  const provider = new URL(request.url).searchParams.get('provider') ?? '';
  if (!getConnector(provider)) return NextResponse.json({ error: 'Unknown connector' }, { status: 400 });
  const ownerDid = auth.identity.actingAs ?? auth.identity.id;
  const headers = { 'Cache-Control': 'no-store' };
  try {
    return NextResponse.json({ ownerDid, grants: await listSlotGrants(ownerDid, provider) }, { headers });
  } catch {
    return NextResponse.json({ error: 'Grant references unavailable' }, { status: 503, headers });
  }
}

import { NextResponse } from 'next/server';
import { authErrorResponse } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { listConnectorRegistrations } from '@/src/lib/kernel/connector-registry-store';
import { connectorPurpose } from '@/src/lib/kernel/connection-holding';

/** Non-secret picker metadata belongs to the verified acting grant principal. */
export async function GET(request: Request) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  const ownerDid = auth.identity.actingAs ?? auth.identity.id;
  const rows = await listConnectorRegistrations(ownerDid);
  const connections = rows.filter(row => row.ownerDid === ownerDid && connectorPurpose(row) === 'inference'
    && row.status === 'active' && !row.revokedAt && !row.orgSuspendedAt && (!row.expiresAt || row.expiresAt.getTime() > Date.now()))
    .map(row => ({ provider: row.provider, slot: row.slot, label: row.label ?? row.slot }));
  return NextResponse.json({ ownerDid, connections }, { headers: { 'Cache-Control': 'no-store' } });
}

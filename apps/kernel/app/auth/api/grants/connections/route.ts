import { NextResponse } from 'next/server';
import { authErrorResponse } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { listConnectorRegistrations } from '@/src/lib/kernel/connector-registry-store';
import { connectionVaultField } from '@/src/lib/kernel/connection-slots';
import { vaultFieldStatus } from '@/src/lib/vault/field-status';

const GITHUB_CREDENTIALS = [
  { prefix: 'github-installation', kind: 'GitHub App installation' },
  { prefix: 'github-oauth', kind: 'GitHub OAuth connection' },
  { prefix: 'github-pat', kind: 'GitHub PAT' },
] as const;

/** Non-secret picker metadata belongs to the verified acting grant principal. */
export async function GET(request: Request) {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return authErrorResponse(auth);
  const ownerDid = auth.identity.actingAs ?? auth.identity.id;
  const rows = await listConnectorRegistrations(ownerDid);
  const live = rows.filter(row => row.ownerDid === ownerDid
    && row.status === 'active' && !row.revokedAt && !row.orgSuspendedAt && (!row.expiresAt || row.expiresAt.getTime() > Date.now()))
    .filter(row => !row.purpose || row.purpose === 'inference');
  const connections = (await Promise.all(live.map(async row => {
    const choice = { provider: row.provider, slot: row.slot, label: row.label ?? row.slot };
    if (row.provider !== 'github') return [choice];
    // Custody status only: never unseal credentials or infer OAuth from a label.
    const credentials = await Promise.all(GITHUB_CREDENTIALS.map(async ({ prefix, kind }) => {
      const status = await vaultFieldStatus(connectionVaultField(prefix, ownerDid, row.slot));
      if (status !== 'ready') return [];
      const audiencePrefix = prefix === 'github-oauth' ? 'github-connection' : prefix;
      return [{ ...choice, credentialKind: kind, audienceDid: `did:imajin:${audiencePrefix}:${row.slot}` }];
    }));
    const available = credentials.flat();
    return available.length ? available : [choice];
  }))).flat();
  return NextResponse.json({ ownerDid, connections }, { headers: { 'Cache-Control': 'no-store' } });
}

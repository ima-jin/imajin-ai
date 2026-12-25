import { requireAuth, resolveActingDid } from '@imajin/auth';
import { sealPat } from '@/src/lib/github/connector';
import { connectionSlot, connectionVaultField } from '@/src/lib/kernel/connection-slots';
import { createConnectorConnection, listConnectorRegistrations, readConnectorRegistration, recordConnectorRegistration } from '@/src/lib/kernel/connector-registry-store';
import { vaultFieldStatus } from '@/src/lib/vault/field-status';

async function requireOwner(request: Request) {
  const auth = await requireAuth(request, { service: 'github', allowMemberActAs: true });
  if ('error' in auth) return Response.json({ error: 'Authentication required' }, { status: auth.status });
  if (auth.identity.subtype !== 'human' || auth.identity.actingFor) {
    return Response.json({ error: 'A direct human owner session is required' }, { status: 403 });
  }
  return auth.identity.actingAs ?? resolveActingDid(auth.identity);
}

/** Custody metadata only: never load or unseal a token for either picker. */
export async function GET(request: Request): Promise<Response> {
  try {
    const owner = await requireOwner(request);
    if (owner instanceof Response) return owner;
    const rows = await listConnectorRegistrations(owner);
    const pats = (await Promise.all(rows.filter(row => row.ownerDid === owner
      && row.provider === 'github' && row.purpose === 'inference'
      && row.status === 'active' && !row.revokedAt && !row.orgSuspendedAt
      && (!row.expiresAt || row.expiresAt.getTime() > Date.now())).map(async row => {
      const status = await vaultFieldStatus(connectionVaultField('github-pat', owner, row.slot));
      return status === 'ready' || status === 'pending-grant'
        ? [{ label: row.slot, audienceDid: `did:imajin:github-pat:${row.slot}` }] : [];
    }))).flat();
    return Response.json({ pats }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ error: 'PAT listing unavailable' }, { status: 503 });
  }
}

/** Human-only custody entrypoint. The response contains identifiers, never credentials. */
export async function POST(request: Request): Promise<Response> {
  try {
    const ownerDid = await requireOwner(request);
    if (ownerDid instanceof Response) return ownerDid;
    const body = await request.json();
    if (typeof body?.label !== 'string' || typeof body?.token !== 'string'
      || body.token.length === 0 || body.token.length > 4096) {
      return Response.json({ error: 'label and token are required' }, { status: 400 });
    }
    let label: string;
    try { label = connectionSlot(body.label); } catch {
      return Response.json({ error: 'Invalid PAT label' }, { status: 400 });
    }
    const existing = await readConnectorRegistration(ownerDid, 'github', label);
    if (!existing || existing.status === 'removed') {
      await createConnectorConnection(ownerDid, 'github', label, label);
    }
    await sealPat(ownerDid, body.token, label);
    await recordConnectorRegistration({
      ownerDid, provider: 'github', slot: label,
      sealedKeyField: connectionVaultField('github-pat', ownerDid, label),
    });
    return Response.json({ label, audienceDid: `did:imajin:github-pat:${label}` }, { status: 201 });
  } catch {
    return Response.json({ error: 'PAT storage unavailable' }, { status: 400 });
  }
}

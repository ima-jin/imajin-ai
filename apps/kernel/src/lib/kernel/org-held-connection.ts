import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db, attestations, connectors, type ConnectorRow } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { deleteFromVault, revokeStaticSecretGrant, sealAndGrantStaticSecret, vaultService } from '@/src/lib/vault';
import { connectorCredentialField } from '@/src/lib/vault/field-grammar';
import { getNodeSigningIdentity, isVaultTier1 } from '@/src/lib/vault/sealing';
import { connectorRegistryId } from './connector-registry-store';
import { getConnector } from './connector-registry';
import { connectInput, ExternalMcpError } from './external-mcp-policy';
import { generateId } from './id';
import { authorizeOrgConnectionAdmin, type OrgConnectionActor } from './org-held-connection-policy';
import { connectorVendor, isHeldBy, isUpstreamConnection } from './connection-holding';
import { findMemberConnection } from './member-connection-gate';
export type { OrgConnectionActor } from './org-held-connection-policy';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function selection(orgDid: string, provider?: string) {
  return and(eq(connectors.ownerDid, orgDid), eq(connectors.slot, 'primary'),
    provider === undefined ? undefined : eq(connectors.provider, provider));
}
function metadata(row: ConnectorRow) {
  return { provider: connectorVendor(row), connectionId: row.id, slot: row.slot, purpose: row.purpose,
    loadedByDid: row.loadedByDid, loadedAt: row.loadedAt,
    status: row.loadedByDid && row.loadedAt ? 'loaded' as const : 'requires-reseal' as const };
}
function providerEntry(provider: string) {
  const entry = getConnector(provider);
  if (!entry || !['static-secret', 'token-paste'].includes(entry.ingestionPattern) || entry.backendPending) {
    throw new ExternalMcpError(400, 'Unsupported service-key provider');
  }
  return entry;
}
async function audit(tx: Transaction, actor: OrgConnectionActor, provider: string, action: 'loaded' | 'replaced' | 'revoked') {
  await tx.insert(attestations).values(await prepareMechanicalAttestation({
    subjectDid: actor.orgDid, type: 'connector.org-held', contextId: actor.orgDid, contextType: 'org-held-connection',
    payload: { orgDid: actor.orgDid, actorDid: actor.actorDid, provider, action },
  }));
}
function locked<T>(actor: OrgConnectionActor, work: (tx: Transaction) => Promise<T>) {
  return db.transaction(async tx => {
    const key = `org-held-connection:${actor.orgDid}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    await authorizeOrgConnectionAdmin(tx, actor);
    return work(tx);
  });
}

/** Only an allowlisted projection leaves the service; reads never unseal. */
export function readOrgHeldConnections(actor: OrgConnectionActor, provider?: string) {
  return locked(actor, async tx => {
    const rows = await tx.select().from(connectors)
      .where(and(selection(actor.orgDid, provider), eq(connectors.status, 'active'),
        isNotNull(connectors.sealedKeyField)))
      .orderBy(connectors.provider);
    const held = rows.filter(row => isHeldBy(row, actor.orgDid) && !isUpstreamConnection(row));
    if (provider !== undefined) {
      if (held.length > 1) throw new ExternalMcpError(409, 'Ambiguous organization connection; repair same-slot duplicates');
      const row = held[0];
      if (!row?.loadedByDid || !row.loadedAt) throw new ExternalMcpError(404, 'No loaded organization connection');
      return metadata(row);
    }
    return { connections: held.map(metadata) };
  });
}

export function loadOrgHeldConnection(actor: OrgConnectionActor, provider: string, raw: unknown) {
  const parsed = connectInput.omit({ orgContextDid: true }).safeParse(raw);
  if (!parsed.success) throw new ExternalMcpError(400, 'Invalid service-key input');
  const entry = providerEntry(provider);
  const { secret } = parsed.data;
  // Metadata cannot become a credential echo through a caller-selected provider/DID.
  if (JSON.stringify([actor, provider, 'loaded', entry.channel]).includes(secret)) {
    throw new ExternalMcpError(400, 'Invalid connection metadata');
  }
  if (isVaultTier1()) throw new ExternalMcpError(409, 'Organization connections require kernel vault custody');
  return locked(actor, async tx => {
    const occupied = await tx.select({ id: connectors.id }).from(connectors)
      .where(and(selection(actor.orgDid, provider), eq(connectors.status, 'active'), isNotNull(connectors.sealedKeyField)));
    if (occupied.length) throw new ExternalMcpError(409, 'Organization connector slot occupied; revoke it before loading');
    const previous = await findMemberConnection(tx, actor.orgDid, provider);
    if (previous?.status === 'removed') throw new ExternalMcpError(409, 'Organization connection unavailable');
    const node = getNodeSigningIdentity();
    // Provider-bound private custody; historical references are never moved.
    const field = connectorCredentialField(provider, actor.orgDid, 'primary', generateId('org'));
    const sealed = await sealAndGrantStaticSecret(field, secret, {
      principalDid: actor.orgDid, granteeDid: node.senderDid, purpose: `connectors:org-held:${provider}`, tx,
    });
    if (previous?.sealedKeyField) await revokeStaticSecretGrant(previous.sealedKeyField, node.senderDid, tx);
    const loadedAt = new Date();
    const [row] = await tx.insert(connectors).values({
      id: previous?.id ?? connectorRegistryId(actor.orgDid, provider, 'primary'),
      ownerDid: actor.orgDid, provider, purpose: 'inference', slot: 'primary', channel: entry.channel,
      connectorDid: node.senderDid, sealedKeyField: field, loadedByDid: actor.actorDid, loadedAt,
      status: 'active',
    }).onConflictDoUpdate({
      target: [connectors.ownerDid, connectors.provider, connectors.purpose, connectors.slot],
      set: { sealedKeyField: field, connectorDid: node.senderDid, loadedByDid: actor.actorDid, loadedAt,
        status: 'active', revokedAt: null, updatedAt: loadedAt },
    }).returning();
    await audit(tx, actor, provider, previous?.status === 'active' ? 'replaced' : 'loaded');
    await vaultService.set(sealed.entry);
    if (previous?.sealedKeyField) await deleteFromVault(previous.sealedKeyField);
    return metadata(row);
  });
}

/** Retain the row and signed vault history; repeated removal is a no-op. */
export function revokeOrgHeldConnection(actor: OrgConnectionActor, provider: string) {
  return locked(actor, async tx => {
    const rows = await tx.select().from(connectors)
      .where(and(selection(actor.orgDid, provider), eq(connectors.status, 'active'), isNotNull(connectors.sealedKeyField)));
    if (rows.length > 1) throw new ExternalMcpError(409, 'Ambiguous organization connection; repair same-slot duplicates');
    const row = rows[0];
    if (!row?.sealedKeyField || row.status !== 'active') return { revoked: true };
    await revokeStaticSecretGrant(row.sealedKeyField, getNodeSigningIdentity().senderDid, tx);
    await tx.update(connectors).set({ status: 'revoked', revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(connectors.id, row.id));
    await audit(tx, actor, provider, 'revoked');
    await deleteFromVault(row.sealedKeyField);
    return { revoked: true };
  });
}

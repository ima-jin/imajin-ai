import { and, eq } from 'drizzle-orm';
import { db, attestations, operatorApprovals, vaultDelegationGrants, vaultOwnerEnvelopes, delegationGrants, delegationGrantEvents } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { canExecuteImport } from './import-authority';
import { importedKeyField, importCapabilityGrantId, validImportMetadata } from './import';
import { parseVaultFieldName, isImportedKeyField, IMPORTED_KEY_NAMESPACE } from './field-grammar';
import { deleteFromVault } from './index';
import { isVaultTier1 } from './sealing';
import { purgeImportedStaging } from './import-staging';

/** Only references are accepted; no credential bytes or caller-supplied audit fields. */
export function validImportRevoke(raw: unknown): raw is { ownerDid: string; field: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const body = raw as Record<string, unknown>;
  return Object.keys(body).length === 2 && typeof body.ownerDid === 'string'
    && typeof body.field === 'string' && isImportedKeyField(body.field);
}

/** Keep history, but destroy every recoverable field-key copy, not only the first consumer's grant. */
export async function revokeImportedCredential(ownerDid: string, field: string, actorDid: string, signingDid: string) {
  if (isVaultTier1()) throw new Error('Import revocation requires node custody');
  const parsed = parseVaultFieldName(field);
  if (!parsed.ok || parsed.value.namespace !== IMPORTED_KEY_NAMESPACE) return false;
  return db.transaction(async tx => {
    // The import proposal is the stable owner binding and serializes repeat revokes.
    const [proposal] = await tx.select().from(operatorApprovals).where(and(
      eq(operatorApprovals.proposalId, parsed.value.name), eq(operatorApprovals.source, 'vault'),
      eq(operatorApprovals.kind, 'vault:import'), eq(operatorApprovals.status, 'applied'),
    )).for('update');
    const detail = proposal?.detail;
    if (!proposal?.appliedAt || !detail || !validImportMetadata(detail)
      || detail.ownerDid !== ownerDid || importedKeyField(proposal.proposalId) !== field
      || !await canExecuteImport(actorDid, ownerDid, tx)) return false;
    const grants = await tx.select({ id: vaultDelegationGrants.id, status: vaultDelegationGrants.status })
      .from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, field)).for('update');
    const [previous] = await tx.select({ id: attestations.id }).from(attestations).where(and(
      eq(attestations.contextId, field), eq(attestations.contextType, 'vault.import'),
      eq(attestations.type, 'vault.key.revoked'),
    )).limit(1);
    if (previous) return true;
    const revokedAt = new Date();
    await tx.insert(attestations).values(await prepareMechanicalAttestation({
      subjectDid: ownerDid, type: 'vault.key.revoked', contextId: field, contextType: 'vault.import',
      payload: { field, ownerDid, fingerprint: detail.fingerprint, actorDid, signingDid,
        revokedAt: revokedAt.toISOString(), grantIds: grants.map(grant => grant.id) },
    }));
    await tx.update(vaultDelegationGrants).set({
      status: 'revoked', revokedAt, wrappedKey: '', wrappedNonce: '',
    }).where(eq(vaultDelegationGrants.field, field));
    // Ordinary grant revocation deliberately retains owner recovery; destroy must not.
    await tx.update(vaultOwnerEnvelopes).set({ wrappedKey: '', wrappedNonce: '' })
      .where(eq(vaultOwnerEnvelopes.field, field));
    if (detail.cloudflare) {
      const grantId = importCapabilityGrantId(proposal.proposalId);
      const revoked = await tx.update(delegationGrants).set({ status: 'revoked', revokedAt })
        .where(and(eq(delegationGrants.id, grantId), eq(delegationGrants.delegatorDid, ownerDid),
          eq(delegationGrants.status, 'active'))).returning({ id: delegationGrants.id });
      if (revoked.length) await tx.insert(delegationGrantEvents).values({
        id: `gevt_${crypto.randomUUID()}`, grantId, event: 'revoked', actorDid, createdAt: revokedAt,
      });
    }
    // Consumed private v1 staging remains recoverable with the node key until
    // purged, unlike v2 history whose field-key copies have just been erased.
    await purgeImportedStaging(detail.stagingRef);
    // Last external write: failure rolls back the audit and key erasure together.
    if (!await deleteFromVault(field)) throw new Error('Import credential unavailable');
    return true;
  });
}

import { and, desc, eq } from 'drizzle-orm';
import { db, registryApps, attestations, operatorApprovals } from '@/src/db';
import { prepareMechanicalAttestation } from '../auth/emit-mechanical-attestation';
import { getOperatorDid } from '../notify/operator-approvals';
import type { OperatorApprovalCard } from '../notify/operator-approvals-service';
import { resolveVaultAuthorization } from '../vault/authorization';
import { APPS_REINSTATE_KIND, LEGACY_REVOCATION_NOTE } from './reinstate-kind';

/** Match the retained row's current revocation, not an arbitrary historical Clear. */
export async function currentAppRevocation(app: { id: string; appDid: string; revokedAt: Date | null }) {
  if (!app.revokedAt) return null;
  const [receipt] = await db.select({ id: attestations.id }).from(attestations).where(and(
    eq(attestations.subjectDid, app.appDid),
    eq(attestations.type, 'registry.app.revoked'),
    eq(attestations.contextId, app.id),
    eq(attestations.contextType, 'registry_app'),
    eq(attestations.issuedAt, app.revokedAt),
  )).orderBy(desc(attestations.id)).limit(1);
  return receipt ?? null;
}

function reinstateDetail(detail: Record<string, unknown> | null) {
  if (!detail || !['appId', 'appDid', 'revokedAt'].every(
    key => typeof detail[key] === 'string' && detail[key].length > 0,
  )) return null;
  const { appId, appDid, revokedAt } = detail as Record<string, string>;
  if (!Number.isFinite(Date.parse(revokedAt))) return null;
  if (detail.revocationId === null && detail.revocationNote === LEGACY_REVOCATION_NOTE) {
    return { appId, appDid, revokedAt, revocationId: null, revocationNote: LEGACY_REVOCATION_NOTE };
  }
  const { revocationId } = detail;
  if (typeof revocationId !== 'string' || !revocationId) return null;
  return { appId, appDid, revocationId, revokedAt };
}

type ReinstateResult =
  | { ok: true; data: { appDid: string; attestationId: string } }
  | { ok: false; error: string };

/** Only the decision route's service-verified, operator-countersigned card may execute. */
export async function executeAppReinstateApproval(card: OperatorApprovalCard): Promise<ReinstateResult> {
  const authorizedBy = resolveVaultAuthorization(card);
  if (card.source !== 'apps' || card.kind !== APPS_REINSTATE_KIND || card.status !== 'approved'
    || card.decision?.decision !== 'approve'
    || authorizedBy?.operatorDid !== card.operatorDid || card.operatorDid !== await getOperatorDid()) {
    return { ok: false, error: 'Reinstatement requires a countersigned operator approve decision' };
  }
  const detail = reinstateDetail(card.detail);
  if (!detail) return { ok: false, error: 'Invalid reinstatement proposal' };
  try {
    return await db.transaction(async tx => {
      // Claim execution on the same retained approval row. A withdrawal, duplicate
      // execution or expired approval cannot race the registry mutation.
      const now = new Date();
      const [approval] = await tx.update(operatorApprovals)
        .set({ status: 'applied', appliedAt: now, updatedAt: now })
        .where(and(eq(operatorApprovals.proposalId, card.proposalId), eq(operatorApprovals.status, 'approved')))
        .returning({ proposalId: operatorApprovals.proposalId });
      if (!approval) throw new Error('Proposal is no longer approved');
      const [app] = await tx.select({
        id: registryApps.id, appDid: registryApps.appDid, revokedAt: registryApps.revokedAt,
      }).from(registryApps).where(and(
        eq(registryApps.id, detail.appId), eq(registryApps.appDid, detail.appDid),
        eq(registryApps.status, 'revoked'), eq(registryApps.revokedAt, new Date(detail.revokedAt)),
      )).for('update');
      if (!app) throw new Error('App revocation changed');
      const [revoke] = await tx.select({ id: attestations.id }).from(attestations).where(and(
        eq(attestations.type, 'registry.app.revoked'),
        eq(attestations.subjectDid, app.appDid), eq(attestations.contextId, app.id),
        eq(attestations.contextType, 'registry_app'), eq(attestations.issuedAt, new Date(detail.revokedAt)),
      )).orderBy(desc(attestations.id)).limit(1);
      // Legacy approval binds the absence of a signed record as well as revoked_at.
      // A receipt arriving after proposal requires a fresh, receipt-paired approval.
      if ((revoke?.id ?? null) !== detail.revocationId) throw new Error('Revocation receipt changed');
      const receipt = await prepareMechanicalAttestation({
        subjectDid: app.appDid, type: 'registry.app.reinstated', contextId: app.id, contextType: 'registry_app',
        payload: { ...detail, authorizedBy },
      });
      await tx.update(registryApps)
        .set({ status: 'active', revokedAt: null, updatedAt: receipt.issuedAt })
        .where(eq(registryApps.id, app.id));
      await tx.insert(attestations).values(receipt);
      return { ok: true as const, data: { appDid: app.appDid, attestationId: receipt.id } };
    });
  } catch {
    return { ok: false, error: 'Could not reinstate app; refresh and propose again if its revocation changed' };
  }
}

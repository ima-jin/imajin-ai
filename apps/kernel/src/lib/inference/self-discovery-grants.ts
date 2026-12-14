import { and, eq, gt, isNull } from 'drizzle-orm';
import { db, delegationGrants, delegationGrantCapabilities } from '@/src/db';

/** Read-only, grantee-bound projection. Never introspects (or updates lastUsedAt). */
export function readDiscoveryGrants(agentDid: string) {
  return db.select({
    grantId: delegationGrants.id,
    grantorDid: delegationGrants.delegatorDid,
    scope: delegationGrantCapabilities.capability,
    connectionPins: delegationGrants.connectionPins,
    audience: delegationGrants.audience,
  }).from(delegationGrants).innerJoin(delegationGrantCapabilities,
    eq(delegationGrantCapabilities.grantId, delegationGrants.id),
  ).where(and(
    eq(delegationGrants.agentDid, agentDid),
    eq(delegationGrants.status, 'active'),
    isNull(delegationGrants.revokedAt),
    gt(delegationGrants.expiresAt, new Date()),
    eq(delegationGrantCapabilities.status, 'active'),
    isNull(delegationGrantCapabilities.revokedAt),
  ));
}

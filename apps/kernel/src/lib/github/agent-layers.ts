import { and, eq, isNull } from 'drizzle-orm';
import { db, agentProvisions, identities } from '@/src/db';
import { isActiveOrgEmployee } from '@/src/lib/auth/agent-employee';
import { isOrgScope } from '@/src/lib/kernel/connection-principal-policy';

/** null preserves legacy personal grants; false is a retired or invalid binding. */
export async function githubAgentLayers(agentDid: string) {
  const rows = await db.select().from(agentProvisions).where(eq(agentProvisions.agentDid, agentDid));
  if (rows.length === 0) return null;
  const [row] = rows;
  if (rows.length !== 1 || row.revokedAt || row.status === 'revoked'
    || (row.bindingStatus && row.bindingStatus !== 'accepted')) return false;
  const [owner] = await db.select({ scope: identities.scope }).from(identities).where(and(
    eq(identities.id, row.servingDid), isNull(identities.suspendedAt),
  )).limit(1);
  if (!owner) return false;
  if (!isOrgScope(owner.scope)) return null;
  // An employee removal invalidates BOTH layers, even an independently issued org grant.
  if (!row.employeeDid || !await isActiveOrgEmployee(row.servingDid, row.employeeDid)) return false;
  return { orgDid: row.servingDid, employeeDid: row.employeeDid };
}

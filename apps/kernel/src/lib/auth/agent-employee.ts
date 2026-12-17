import { and, eq, isNull } from 'drizzle-orm';
import { db, identities, identityMembers } from '@/src/db';

/** Employee authority is a live human membership, never the serving org itself. */
export async function isActiveOrgEmployee(
  orgDid: string, employeeDid: string, reader: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  if (employeeDid === orgDid) return false;
  const [employee] = await reader.select({ did: identities.id }).from(identities).where(and(
    eq(identities.id, employeeDid), eq(identities.scope, 'actor'),
    eq(identities.subtype, 'human'), isNull(identities.suspendedAt),
  )).limit(1);
  if (!employee) return false;
  const [membership] = await reader.select({ did: identityMembers.memberDid }).from(identityMembers).where(and(
    eq(identityMembers.identityDid, orgDid), eq(identityMembers.memberDid, employeeDid),
    isNull(identityMembers.removedAt),
  )).limit(1);
  return Boolean(membership);
}

export async function isEmployeeProvisionAdmin(
  orgDid: string, actorDid: string, reader: Pick<typeof db, 'select'> = db,
) {
  return isOrgServiceAdmin(orgDid, actorDid, 'auth', reader);
}

/** A live owner/admin role, scoped to the service being configured. */
export async function isOrgServiceAdmin(
  orgDid: string, actorDid: string, service: string, reader: Pick<typeof db, 'select'> = db,
) {
  if (!await isActiveOrgEmployee(orgDid, actorDid, reader)) return false;
  const members = await reader.select().from(identityMembers).where(and(
    eq(identityMembers.identityDid, orgDid), eq(identityMembers.memberDid, actorDid),
    isNull(identityMembers.removedAt),
  ));
  return members.some(member => ['owner', 'admin'].includes(member.role)
    && (!member.allowedServices || member.allowedServices.includes(service)));
}

import { and, eq, isNull } from 'drizzle-orm';
import { db, identities, identityMembers } from '@/src/db';
import { InstanceError } from './instance-registry';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** An acting selector is not ownership: recheck the signing human and org owner. */
export async function requireOwnerPrincipal(tx: Transaction, ownerDid: string, actorDid: string) {
  const [human] = await tx.select().from(identities).where(eq(identities.id, actorDid)).for('share');
  const [owner] = await tx.select().from(identities).where(eq(identities.id, ownerDid)).for('share');
  if (human?.scope !== 'actor' || human.subtype !== 'human' || human.suspendedAt || !owner || owner.suspendedAt) {
    throw new InstanceError('Current human owner required', 403);
  }
  if (actorDid !== ownerDid) {
    const [membership] = await tx.select().from(identityMembers).where(and(
      eq(identityMembers.identityDid, ownerDid), eq(identityMembers.memberDid, actorDid),
      eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt),
    )).for('share');
    if (!['business', 'community', 'family'].includes(owner.scope) || !membership
      || (membership.allowedServices && !membership.allowedServices.includes('auth'))) {
      throw new InstanceError('Current organization owner required', 403);
    }
  }
  return human;
}

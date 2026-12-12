import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, identities, identityMembers } from '@/src/db';
import { listProfileSshKeys } from '@/src/lib/profile/ssh-keys';
import { listGrantsForDelegator } from './grants';

/** Owner organization, its current human owners, and explicitly granted runtime operators only. */
export async function boxAccessKeys(ownerDid: string, agentDid: string, reader: Pick<typeof db, 'select'> = db) {
  const owners = await reader.select({ did: identityMembers.memberDid, services: identityMembers.allowedServices })
    .from(identityMembers).where(and(eq(identityMembers.identityDid, ownerDid),
      eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt)));
  const grants = await listGrantsForDelegator(ownerDid, reader);
  const operators = grants.filter(grant => ['active', 'expiring'].includes(grant.status)
    && grant.capabilities.includes('runtime:operate')
    && (grant.audience.type === 'all' || (grant.audience.type === 'dids' && grant.audience.values.includes(agentDid))))
    .map(grant => grant.agentDid);
  const candidates = [...new Set([ownerDid, ...owners.filter(owner => !owner.services || owner.services.includes('auth'))
    .map(owner => owner.did), ...operators])];
  const live = await reader.select({ did: identities.id }).from(identities)
    .where(and(inArray(identities.id, candidates), isNull(identities.suspendedAt)));
  const keys = await Promise.all(live.map(identity => listProfileSshKeys(identity.did, reader)));
  return [...new Set(keys.flat().map(key => key.publicKey))].sort((a, b) => a.localeCompare(b, 'en'));
}

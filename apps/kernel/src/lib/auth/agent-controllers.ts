import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, agentProvisions, identities, identityMembers } from '@/src/db';
import { listGrantsForDelegator } from './grants';
import { instanceBindings } from './instance-bindings';

export type ControllerVia = 'owner' | 'org_owner' | 'org_admin' | 'runtime_operate';
type Reader = Pick<typeof db, 'select'>;

async function addOrgControllers(ownerDid: string, controllers: Map<string, ControllerVia>, reader: Reader) {
  const members = await reader.select({
    did: identityMembers.memberDid, role: identityMembers.role, services: identityMembers.allowedServices,
  }).from(identityMembers).where(and(eq(identityMembers.identityDid, ownerDid),
    inArray(identityMembers.role, ['owner', 'admin']), isNull(identityMembers.removedAt)));
  // Owner roles win even when duplicate historical membership rows exist.
  for (const role of ['owner', 'admin']) {
    for (const member of members.filter(member => member.role === role
      && (!member.services || member.services.includes('auth')))) {
      if (!controllers.has(member.did)) controllers.set(member.did, role === 'owner' ? 'org_owner' : 'org_admin');
    }
  }
}

async function addRuntimeControllers(ownerDid: string, agentDid: string, controllers: Map<string, ControllerVia>, reader: Reader) {
  const grants = await listGrantsForDelegator(ownerDid, reader);
  for (const grant of grants) {
    if (['active', 'expiring'].includes(grant.status) && grant.capabilities.includes('runtime:operate')
      && (grant.audience.type === 'all'
        || (grant.audience.type === 'dids' && grant.audience.values.includes(agentDid)))
      && !controllers.has(grant.agentDid)) {
      controllers.set(grant.agentDid, 'runtime_operate');
    }
  }
}

async function agentOwner(agentDid: string, reader: Reader): Promise<string | null> {
  const provisions = await reader.select().from(agentProvisions).where(eq(agentProvisions.agentDid, agentDid));
  // An existing provision, including a retirement or ambiguity, is authoritative.
  if (provisions.length) {
    const [provision] = provisions;
    return provisions.length === 1 && !provision.revokedAt && provision.status !== 'revoked'
      ? provision.servingDid : null;
  }
  const bindings = await instanceBindings({ agentDid }, reader);
  return bindings.length === 1 ? bindings[0].ownerDid : null;
}

/**
 * Fresh storage-only authority; no actAs, registry/config owner, or membership
 * fallback for an unbound agent. null means unknown/inactive agent.
 * Precedence: owner, org owner, org admin, runtime operator. No cache.
 */
export async function controllersOf(agentDid: string, reader: Reader = db) {
  const [agent] = await reader.select({ id: identities.id }).from(identities).where(and(
    eq(identities.id, agentDid), eq(identities.scope, 'actor'),
    eq(identities.subtype, 'agent'), isNull(identities.suspendedAt),
  )).limit(1);
  if (!agent) return null;
  const controllers = new Map<string, ControllerVia>();
  const ownerDid = await agentOwner(agentDid, reader);
  if (!ownerDid) return { ownerDid, controllers };
  const [owner] = await reader.select({ scope: identities.scope }).from(identities)
    .where(and(eq(identities.id, ownerDid), isNull(identities.suspendedAt))).limit(1);
  if (!owner) return { ownerDid, controllers };
  controllers.set(ownerDid, 'owner');
  if (['business', 'community', 'family'].includes(owner.scope)) {
    await addOrgControllers(ownerDid, controllers, reader);
  }
  await addRuntimeControllers(ownerDid, agentDid, controllers, reader);
  const live = await reader.select({ did: identities.id }).from(identities)
    .where(and(inArray(identities.id, [...controllers.keys()]), isNull(identities.suspendedAt)));
  const liveDids = new Set(live.map(identity => identity.did));
  for (const did of controllers.keys()) {
    if (!liveDids.has(did)) controllers.delete(did);
  }
  return { ownerDid, controllers };
}

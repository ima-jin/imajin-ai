import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, agentProvisions, identities, identityMembers } from '@/src/db';
import { listGrantsForDelegator } from './grants';
import { instanceBindings } from './instance-bindings';
import { isActiveOrgEmployee } from './agent-employee';

export type ControllerVia = 'owner' | 'employee' | 'org_owner' | 'org_admin' | 'runtime_operate';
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

async function addEmployee(ownerDid: string, employeeDid: string | null, controllers: Map<string, ControllerVia>, reader: Reader) {
  if (employeeDid && await isActiveOrgEmployee(ownerDid, employeeDid, reader)) {
    controllers.set(employeeDid, 'employee');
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

async function agentOwner(agentDid: string, reader: Reader) {
  const provisions = await reader.select().from(agentProvisions).where(eq(agentProvisions.agentDid, agentDid));
  // An existing provision, including a retirement or ambiguity, is authoritative.
  if (provisions.length) {
    const [provision] = provisions;
    return provisions.length === 1 && !provision.revokedAt && provision.status !== 'revoked'
      && (!provision.bindingStatus || provision.bindingStatus === 'accepted')
      ? { ownerDid: provision.servingDid, employeeDid: provision.employeeDid } : null;
  }
  const bindings = await instanceBindings({ agentDid }, reader);
  return bindings.length === 1 ? { ownerDid: bindings[0].ownerDid, employeeDid: null } : null;
}

/**
 * Fresh storage-only authority; no actAs, registry/config owner, or membership
 * fallback for an unbound agent. null means unknown/inactive agent.
 * Precedence: personal owner, employee, org owner, org admin, runtime operator.
 * Org DIDs themselves are never controllers. No cache.
 */
export async function controllersOf(agentDid: string, reader: Reader = db) {
  const [agent] = await reader.select({ id: identities.id }).from(identities).where(and(
    eq(identities.id, agentDid), eq(identities.scope, 'actor'),
    eq(identities.subtype, 'agent'), isNull(identities.suspendedAt),
  )).limit(1);
  if (!agent) return null;
  const controllers = new Map<string, ControllerVia>();
  const binding = await agentOwner(agentDid, reader);
  if (!binding) return { ownerDid: null, controllers };
  const { ownerDid, employeeDid } = binding;
  const [owner] = await reader.select({ scope: identities.scope }).from(identities)
    .where(and(eq(identities.id, ownerDid), isNull(identities.suspendedAt))).limit(1);
  if (!owner) return { ownerDid, controllers };
  const isOrg = ['business', 'community', 'family'].includes(owner.scope);
  if (isOrg) {
    await addEmployee(ownerDid, employeeDid, controllers, reader);
    await addOrgControllers(ownerDid, controllers, reader);
  } else {
    controllers.set(ownerDid, 'owner');
  }
  await addRuntimeControllers(ownerDid, agentDid, controllers, reader);
  if (isOrg) controllers.delete(ownerDid);
  const live = await reader.select({ did: identities.id }).from(identities)
    .where(and(inArray(identities.id, [...controllers.keys()]), isNull(identities.suspendedAt)));
  const liveDids = new Set(live.map(identity => identity.did));
  for (const did of controllers.keys()) {
    if (!liveDids.has(did)) controllers.delete(did);
  }
  return { ownerDid, controllers };
}

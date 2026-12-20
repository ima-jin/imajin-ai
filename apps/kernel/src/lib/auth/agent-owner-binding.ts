import { and, eq, isNull } from 'drizzle-orm';
import { db, agentProvisions, attestations, identities, identityMembers } from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { parseOperatorSignature, verifyOperatorCountersignature } from '@/src/lib/notify/operator-countersign';
import { instanceEventProof, projectInstance, verifyInstanceEvent, type InstanceEvent } from './instance-events';
import { prepareInstanceEvent } from './instance-event-signing';
import { announceInstanceEvent, InstanceError } from './instance-registry';
import { EXISTING_AGENT_TEMPLATE, ownerBindingContent, type OwnerBindingIntent } from './agent-owner-binding-contract';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function bindingInput(raw: unknown, ownerDid: string) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InstanceError('JSON object required', 400);
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !['action', 'agentDid', 'harness', 'decidedAt', 'operatorSignature'].includes(key))) {
    throw new InstanceError('Unknown binding field', 400);
  }
  if (input.action !== 'bind' && input.action !== 'revoke') throw new InstanceError('action must be bind or revoke', 400);
  if (typeof input.agentDid !== 'string' || !/^did:imajin:[A-Za-z0-9_-]{1,128}$/.test(input.agentDid)) {
    throw new InstanceError('agentDid must be an Imajin DID', 400);
  }
  if (input.harness !== 'openclaw' && input.harness !== 'nanoclaw') throw new InstanceError('Unsupported harness', 400);
  if (typeof input.decidedAt !== 'string' || !Number.isFinite(Date.parse(input.decidedAt))
    || Math.abs(Date.now() - Date.parse(input.decidedAt)) > 60_000) throw new InstanceError('Stale binding signature', 400);
  const parsed = parseOperatorSignature(input.operatorSignature);
  if (!parsed.ok || !parsed.value) throw new InstanceError('Owner signature required', 400);
  const intent: OwnerBindingIntent = { action: input.action, agentDid: input.agentDid, ownerDid, harness: input.harness };
  return { intent, decidedAt: input.decidedAt, operatorSignature: parsed.value };
}

async function requireOwner(tx: Transaction, ownerDid: string, actorDid: string, agentDid: string) {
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
  const owners = await tx.select().from(identityMembers).where(and(
    eq(identityMembers.identityDid, agentDid), eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt),
  )).for('share');
  if (owners.length !== 1 || owners[0].memberDid !== ownerDid
    || (owners[0].allowedServices && !owners[0].allowedServices.includes('auth'))) {
    throw new InstanceError('Only the existing agent owner may bind or revoke ownership', 403);
  }
}

/** No grant, actAs, runtime controller or node-operator fallback establishes ownership. */
export async function bindExistingAgentOwner(ownerDid: string, actorDid: string, raw: unknown) {
  const { intent, decidedAt, operatorSignature } = bindingInput(raw, ownerDid);
  const result = await db.transaction(async tx => {
    // Serialize first binding/revocation on the same existing identity, not an absent row.
    const [agent] = await tx.select().from(identities).where(eq(identities.id, intent.agentDid)).for('update');
    if (agent?.scope !== 'actor' || !['agent', 'presence'].includes(agent.subtype ?? '') || agent.suspendedAt) {
      throw new InstanceError('Active agent or presence DID required', 404);
    }
    await requireOwner(tx, ownerDid, actorDid, agent.id);
    const contentHash = ownerBindingContent(intent);
    const verified = await verifyOperatorCountersignature(actorDid, { contentHash, decision: 'approve', decidedAt }, operatorSignature, tx);
    if (!verified.ok) throw new InstanceError('Invalid owner signature', 403);
    const provisions = await tx.select({ id: agentProvisions.id }).from(agentProvisions)
      .where(eq(agentProvisions.agentDid, agent.id)).limit(1);
    // Include all retained instance history, not only live, valid projections.
    const rows = await tx.select().from(attestations).where(and(
      eq(attestations.subjectDid, agent.id), eq(attestations.contextType, 'agent.instance'),
    ));
    if (provisions.length) throw new InstanceError('A provision already exists; binding cannot be replaced', 409);
    let previous: InstanceEvent | null = null;
    if (intent.action === 'bind') {
      if (rows.length) throw new InstanceError('Instance history already exists; binding cannot be replaced', 409);
    } else {
      const events = rows.map(row => ({
        type: row.type, issuer: row.issuerDid, subject: row.subjectDid, scope: 'instance', payload: row.payload,
      } as InstanceEvent));
      previous = projectInstance(events);
      if (!previous || previous.payload.ownerDid !== ownerDid || previous.payload.template !== EXISTING_AGENT_TEMPLATE) {
        throw new InstanceError('Owner binding not found', 404);
      }
      if (previous.type === 'instance.destroyed') throw new InstanceError('Binding already revoked', 409);
    }
    const instanceId = previous?.payload.instanceId ?? generateId('inst');
    const payload = {
      ...(previous ? instanceEventProof(previous).unsigned.payload : {
        instanceId, agentDid: agent.id, ownerDid, handle: agent.handle ?? agent.id, name: agent.name ?? agent.handle ?? agent.id,
        template: EXISTING_AGENT_TEMPLATE, target: 'owner-box' as const, harness: intent.harness,
        context_id: instanceId, context_type: 'agent.instance' as const,
      }),
      eventId: generateId('iev'), actorDid, sequence: previous ? previous.payload.sequence + 1 : 0,
      previousEventId: previous?.payload.eventId ?? null, at: new Date().toISOString(),
      ownerBinding: { ...intent, contentHash, decidedAt, operatorSignature },
    };
    const prepared = await prepareInstanceEvent(payload, intent.action === 'bind' ? 'created' : 'destroyed');
    if (!verifyInstanceEvent(prepared.event)) throw new Error('Instance signing identity unavailable');
    await tx.insert(attestations).values(prepared.row);
    return prepared.event;
  });
  await announceInstanceEvent(result);
  return { agentDid: intent.agentDid, ownerDid, instanceId: result.payload.instanceId,
    state: intent.action === 'bind' ? 'bound' : 'revoked', eventId: result.payload.eventId };
}

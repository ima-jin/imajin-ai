/** Read-only instance registry projection; no identity minting or lifecycle writes. */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, attestations, identities } from '@/src/db';
import { INSTANCE_TYPES, projectInstance, type InstanceEvent } from './instance-events';
import { EXISTING_AGENT_TEMPLATE } from './agent-owner-binding-contract';

export class InstanceError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function requireBusiness(ownerDid: string, tx: Pick<typeof db, 'select'> = db, lock = false) {
  const query = tx.select({ handle: identities.handle, scope: identities.scope }).from(identities)
    .where(and(eq(identities.id, ownerDid), isNull(identities.suspendedAt))).limit(1);
  const [owner] = await (lock ? query.for('update') : query);
  if (owner?.scope !== 'business') throw new InstanceError('Only a business DID may manage instances', 403);
  return owner;
}

/** Immutable attestations are the sole registry store; no runtime RPC or status table. */
export async function instanceHistory(ownerDid: string, tx: Pick<typeof db, 'select'> = db, instanceId?: string) {
  const rows = await tx.select().from(attestations).where(and(
    eq(attestations.contextType, 'agent.instance'), inArray(attestations.type, [...INSTANCE_TYPES]),
    sql`${attestations.payload}->>'ownerDid' = ${ownerDid}`,
    ...(instanceId ? [eq(attestations.contextId, instanceId)] : []),
  ));
  const events: InstanceEvent[] = rows.map(row => ({
    type: row.type as InstanceEvent['type'], issuer: row.issuerDid, subject: row.subjectDid,
    scope: 'instance', payload: row.payload as InstanceEvent['payload'],
  }));
  return events.filter(event => event.payload.ownerDid === ownerDid);
}

export function instanceView(event: InstanceEvent) {
  const { instanceId, ownerDid, agentDid, handle, name, template, target, harness, sequence } = event.payload;
  return { instanceId, ownerDid, agentDid, serviceOf: [ownerDid], handle, name, template, target, harness,
    state: event.type.slice('instance.'.length), sequence };
}

export async function getInstance(ownerDid: string, instanceId: string) {
  await requireBusiness(ownerDid);
  const events = await instanceHistory(ownerDid, db, instanceId);
  const latest = projectInstance(events);
  if (!latest || latest.payload.template === EXISTING_AGENT_TEMPLATE) throw new InstanceError('Instance not found', 404);
  events.sort((a, b) => a.payload.sequence - b.payload.sequence);
  return { instance: instanceView(latest), events };
}


import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, attestations, identities } from '@/src/db';
import { INSTANCE_TYPES, projectInstance, type InstanceEvent } from './instance-events';

/** Read-only serviceOf binding; deliberately never creates role=agent membership. */
export async function instanceBindings(
  selector: { ownerDid: string } | { agentDid: string },
  executor: Pick<typeof db, 'select'> = db,
  includePresence = false,
) {
  const rows = await executor.select({
    type: attestations.type, issuer: attestations.issuerDid, subject: attestations.subjectDid,
    payload: attestations.payload, handle: identities.handle, name: identities.name,
  }).from(attestations).innerJoin(identities, eq(attestations.subjectDid, identities.id)).where(and(
    eq(attestations.contextType, 'agent.instance'), inArray(attestations.type, [...INSTANCE_TYPES]),
    eq(identities.scope, 'actor'),
    inArray(identities.subtype, includePresence ? ['agent', 'presence'] : ['agent']),
    isNull(identities.suspendedAt),
    'ownerDid' in selector
      ? sql`${attestations.payload}->>'ownerDid' = ${selector.ownerDid}`
      : eq(attestations.subjectDid, selector.agentDid),
  ));
  const groups = new Map<string, { events: InstanceEvent[]; handle: string | null; name: string | null }>();
  for (const row of rows) {
    const event = { type: row.type, issuer: row.issuer, subject: row.subject, scope: 'instance', payload: row.payload } as InstanceEvent;
    const id = event.payload.instanceId;
    const group = groups.get(id) ?? { events: [], handle: row.handle, name: row.name };
    group.events.push(event);
    groups.set(id, group);
  }
  return [...groups.values()].flatMap(group => {
    const latest = projectInstance(group.events);
    if (!latest || latest.type === 'instance.destroyed') return [];
    const genesis = group.events.find(event => event.type === 'instance.created')!;
    return [{
      did: latest.payload.agentDid, ownerDid: latest.payload.ownerDid,
      handle: group.handle, name: group.name, servingSince: genesis.payload.at,
      harness: latest.payload.harness, state: latest.type.slice('instance.'.length),
    }];
  });
}

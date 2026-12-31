import { db, attestations } from '@/src/db';
import { publish } from '@imajin/bus';
import { generateId } from '@/src/lib/kernel/id';
import { createLogger } from '@imajin/logger';
import { mintSealedAgentIdentity, validateHandle } from './agent-identity';
import { defaultAgentHandle } from './agent-handle';
import { instanceEventProof, projectInstance, type InstanceEvent, type InstanceState } from './instance-events';
import { prepareInstanceEvent } from './instance-event-signing';
import { EXISTING_AGENT_TEMPLATE } from './agent-owner-binding-contract';

import { InstanceError, requireBusiness, instanceHistory, instanceView } from './instance-reader';
export { InstanceError, requireBusiness, instanceHistory, instanceView, getInstance } from './instance-reader';

const log = createLogger('kernel');
let deliveryFailures = 0;

export interface CreateInstanceInput {
  name: string;
  handle?: string;
  template: string;
  target: 'imajin-ml' | 'owner-box';
  harness: 'nanoclaw' | 'openclaw' | 'github-actions';
}

/** Closed selectors only; templates are data, never shell commands or URLs. */
export function validateInstanceInput(value: unknown): CreateInstanceInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InstanceError('JSON object required', 400);
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['name', 'handle', 'template', 'target', 'harness'].includes(key))) {
    throw new InstanceError('Unknown instance field', 400);
  }
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) {
    throw new InstanceError('name must be 1-100 characters', 400);
  }
  if (input.handle !== undefined) validateHandle(input.handle);
  if (typeof input.template !== 'string' || input.template.length > 512
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[A-Za-z0-9_./-]+:[A-Za-z0-9_./-]+$/.test(input.template)
    || input.template.split(/[@:/]/).some(part => part === '.' || part === '..' || part === '')) {
    throw new InstanceError('template must be owner/repo@ref:path without traversal', 400);
  }
  if (input.target !== 'imajin-ml' && input.target !== 'owner-box') throw new InstanceError('Unsupported target', 400);
  if (!['nanoclaw', 'openclaw', 'github-actions'].includes(input.harness as string)) throw new InstanceError('Unsupported harness', 400);
  if (input.harness === 'github-actions' && input.target !== 'owner-box') throw new InstanceError('GitHub Actions requires owner-box placement', 400);
  return { name: input.name.trim(), handle: input.handle as string | undefined,
    template: input.template, target: input.target, harness: input.harness as CreateInstanceInput['harness'] };
}

export async function announceInstanceEvent(event: InstanceEvent) {
  // The signed durable history is replayable if a subscriber/bus is unavailable.
  try { await publish(event.type, { issuer: event.issuer, subject: event.subject, scope: event.scope, payload: structuredClone(event.payload) }); }
  catch {
    deliveryFailures += 1;
    log.error({ eventId: event.payload.eventId, deliveryFailures }, 'Instance event delivery failed; replay signed history');
  }
}

export async function createInstance(ownerDid: string, actorDid: string, input: CreateInstanceInput) {
  const validated = validateInstanceInput(input);
  const event = await db.transaction(async tx => {
    const owner = await requireBusiness(ownerDid, tx, true);
    const instanceId = generateId('inst');
    const agent = await mintSealedAgentIdentity({
      actingDid: ownerDid, handle: validated.handle ?? defaultAgentHandle(owner.handle), displayName: validated.name,
    }, tx);
    const prepared = await prepareInstanceEvent({
      eventId: generateId('iev'), instanceId, ownerDid, actorDid, agentDid: agent.did,
      handle: agent.handle, name: validated.name, template: validated.template,
      target: validated.target, harness: validated.harness, sequence: 0, previousEventId: null,
      at: new Date().toISOString(), context_id: instanceId, context_type: 'agent.instance',
    }, 'created');
    await tx.insert(attestations).values(prepared.row);
    return prepared.event;
  });
  await announceInstanceEvent(event);
  return { instance: instanceView(event), event };
}

export async function listInstances(ownerDid: string) {
  await requireBusiness(ownerDid);
  const events = await instanceHistory(ownerDid);
  const groups = new Map<string, InstanceEvent[]>();
  for (const event of events) {
    const id = event.payload.instanceId;
    groups.set(id, [...(groups.get(id) ?? []), event]);
  }
  return [...groups.values()].map(history => projectInstance(history)!)
    .filter(event => event.type !== 'instance.destroyed' && event.payload.template !== EXISTING_AGENT_TEMPLATE).map(instanceView);
}

export async function transitionInstance(ownerDid: string, actorDid: string, instanceId: string, state: Exclude<InstanceState, 'created'>) {
  const event = await db.transaction(async tx => {
    await requireBusiness(ownerDid, tx, true);
    const latest = projectInstance(await instanceHistory(ownerDid, tx, instanceId));
    if (!latest || latest.payload.template === EXISTING_AGENT_TEMPLATE) throw new InstanceError('Instance not found', 404);
    if (latest.type === `instance.${state}`) return latest; // retry republishes the same signed event
    if (latest.type === 'instance.destroyed') throw new InstanceError('Instance is destroyed', 409);
    if (state === 'stopped' && latest.type !== 'instance.started') throw new InstanceError('Instance is not started', 409);
    const previous = instanceEventProof(latest).unsigned.payload;
    const prepared = await prepareInstanceEvent({
      ...previous, actorDid, eventId: generateId('iev'), previousEventId: previous.eventId,
      sequence: previous.sequence + 1, at: new Date().toISOString(),
    }, state);
    await tx.insert(attestations).values(prepared.row);
    return prepared.event;
  });
  await announceInstanceEvent(event);
  return { instance: instanceView(event), event };
}

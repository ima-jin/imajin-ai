import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { crypto, isVerifiedTier, resolveActingDid, type Identity } from '@imajin/auth';
import {
  db, identities, identityMembers, agentProvisions, connections, attestations,
  conversationsV2, conversationMembers, messagesV2, challenges,
} from '@/src/db';
import { instanceBindings } from '@/src/lib/auth/instance-bindings';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { dmDid } from '@/src/lib/chat/conversation-did';
import { generateId } from '@/src/lib/kernel/id';
import { isAgentCapableSubtype } from '@/src/lib/kernel/connection-principal-policy';
import { forEachSequential } from '@/src/lib/async/sequential';

type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class AgentConnectionError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Re-read the human and org membership; a cached act-as role is not authority. */
export async function brokerPrincipal(identity: Identity, tx: Executor, requireVerified: boolean) {
  const ownerDid = resolveActingDid(identity);
  const [actor] = await tx.select().from(identities).where(eq(identities.id, identity.id)).for('share');
  if (identity.actingFor || actor?.scope !== 'actor' || isAgentCapableSubtype(actor.subtype) || actor.suspendedAt) {
    throw new AgentConnectionError('Only the owning principal may broker agent connections', 403);
  }
  const [owner] = ownerDid === actor.id ? [actor] : await tx.select().from(identities)
    .where(eq(identities.id, ownerDid)).for('share');
  if (!owner || owner.suspendedAt) throw new AgentConnectionError('Owner unavailable', 403);
  if (ownerDid !== actor.id) {
    const members = await tx.select().from(identityMembers).where(and(
      eq(identityMembers.identityDid, ownerDid), eq(identityMembers.memberDid, actor.id),
      eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt),
    )).for('share');
    if (!['business', 'community', 'family'].includes(owner.scope)
      || !members.some(member => !member.allowedServices?.length || member.allowedServices.includes('auth'))) {
      throw new AgentConnectionError('Only an organization owner with auth access may broker connections', 403);
    }
  }
  if (requireVerified && !isVerifiedTier(owner.tier)) {
    throw new AgentConnectionError('The brokering owner must have a verified identity', 403);
  }
  return owner;
}

/** Ownership/serviceOf, never grants or knock acceptance. Presence is agent-capable too. */
export async function listBrokerAgents(ownerDid: string, tx: Executor) {
  const ownership = await tx.select({
    identityDid: identityMembers.identityDid, memberDid: identityMembers.memberDid, role: identityMembers.role,
  }).from(identityMembers).where(and(isNull(identityMembers.removedAt), or(
    and(eq(identityMembers.memberDid, ownerDid), eq(identityMembers.role, 'owner')),
    and(eq(identityMembers.identityDid, ownerDid), eq(identityMembers.role, 'agent')),
  ))).for('share');
  const membership = ownership.map(row => ({ did: row.role === 'owner' ? row.identityDid : row.memberDid }));
  const provisions = await tx.select({ did: agentProvisions.agentDid }).from(agentProvisions).where(and(
    eq(agentProvisions.servingDid, ownerDid), isNull(agentProvisions.revokedAt),
    inArray(agentProvisions.status, ['identity_minted', 'grants_issued', 'envelope_rendered', 'awaiting_boot', 'booted']),
  )).for('share');
  const instances = await instanceBindings({ ownerDid }, tx, true);
  const dids = [...new Set([...membership, ...provisions, ...instances].map(row => row.did)
    .filter((did): did is string => Boolean(did) && did !== ownerDid))];
  if (!dids.length) return [];
  return tx.select({
    did: identities.id, handle: identities.handle, name: identities.name, subtype: identities.subtype,
  }).from(identities).where(and(
    inArray(identities.id, dids), eq(identities.scope, 'actor'),
    inArray(identities.subtype, ['agent', 'presence']), isNull(identities.suspendedAt),
  )).orderBy(identities.handle);
}

export function readAgentConnections(identity: Identity) {
  return db.transaction(async tx => {
    const owner = await brokerPrincipal(identity, tx, false);
    const agents = await listBrokerAgents(owner.id, tx);
    const dids = agents.map(agent => agent.did);
    const rows = dids.length ? await tx.select().from(connections).where(and(
      inArray(connections.didA, dids), inArray(connections.didB, dids), isNull(connections.disconnectedAt),
    )) : [];
    return { ownerDid: owner.id, agents, connections: rows };
  });
}

export function parseAgentPair(body: unknown): [string, string] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AgentConnectionError('Expected an object', 400);
  }
  const { didA, didB } = body as Record<string, unknown>;
  if (typeof didA !== 'string' || typeof didB !== 'string'
    || !/^did:\S+$/.test(didA) || !/^did:\S+$/.test(didB) || didA === didB) {
    throw new AgentConnectionError('Supply two distinct agent DIDs', 400);
  }
  return [didA, didB].sort((a, b) => a.localeCompare(b)) as [string, string];
}

async function requireControlledPair(ownerDid: string, pair: [string, string], tx: Executor) {
  const agents = await listBrokerAgents(ownerDid, tx);
  if (!pair.every(did => agents.some(agent => agent.did === did))) {
    throw new AgentConnectionError('You must control both agent identities', 403);
  }
}

export function prepareAgentConnection(identity: Identity, pair: [string, string], disconnect: boolean) {
  return db.transaction(async tx => {
    const owner = await brokerPrincipal(identity, tx, !disconnect);
    await requireControlledPair(owner.id, pair, tx);
    const challengeId = generateId('agentconn');
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const message = JSON.stringify({
      purpose: 'agent.connection.broker:v1', challengeId, brokerDid: owner.id, actorDid: identity.id,
      didA: pair[0], didB: pair[1], action: disconnect ? 'disconnect' : 'connect', expiresAt: expiresAt.toISOString(),
    });
    // Like adoption proofs, these must never be accepted as login challenges.
    await tx.insert(challenges).values({ id: challengeId, identityId: null, challenge: message, expiresAt });
    return { challengeId, message, actorDid: identity.id };
  });
}

async function verifyBrokerProof(
  tx: Executor, identity: Identity, ownerDid: string, pair: [string, string], disconnect: boolean, body: unknown,
) {
  const { challengeId, signature } = body as Record<string, unknown>;
  if (typeof challengeId !== 'string' || !challengeId.startsWith('agentconn_')
    || typeof signature !== 'string' || !/^[a-f0-9]{128}$/i.test(signature)) {
    throw new AgentConnectionError('A signed broker intent is required', 400);
  }
  const [proof] = await tx.select().from(challenges).where(eq(challenges.id, challengeId)).for('update');
  if (!proof || proof.usedAt || proof.expiresAt <= new Date()) {
    throw new AgentConnectionError('Broker intent expired or already used', 403);
  }
  const intent = JSON.parse(proof.challenge);
  const [actor] = await tx.select({ publicKey: identities.publicKey }).from(identities)
    .where(eq(identities.id, identity.id));
  const expected = {
    purpose: 'agent.connection.broker:v1', brokerDid: ownerDid, actorDid: identity.id,
    didA: pair[0], didB: pair[1], action: disconnect ? 'disconnect' : 'connect',
  };
  if (Object.entries(expected).some(([key, value]) => intent[key] !== value)
    || !crypto.verifySync(signature, proof.challenge, actor.publicKey)) {
    throw new AgentConnectionError('Invalid owner signature or broker intent', 403);
  }
  await tx.update(challenges).set({ usedAt: new Date() }).where(eq(challenges.id, challengeId));
  return { message: proof.challenge, signature, signerDid: identity.id };
}

/** Connection, signed owner/actor evidence and shared system timeline commit atomically. */
export function changeAgentConnection(identity: Identity, pair: [string, string], disconnect: boolean, proof: unknown) {
  return db.transaction(async tx => {
    const owner = await brokerPrincipal(identity, tx, !disconnect);
    // Match existing connection writers' ordered identity locks, including reconnect.
    await forEachSequential(pair, async did => {
      await tx.select({ id: identities.id }).from(identities).where(eq(identities.id, did)).for('update');
    });
    await requireControlledPair(owner.id, pair, tx);
    const ownerProof = await verifyBrokerProof(tx, identity, owner.id, pair, disconnect, proof);
    const [didA, didB] = pair;
    const where = and(eq(connections.didA, didA), eq(connections.didB, didB));
    const [existing] = await tx.select().from(connections).where(where).for('update');
    if (disconnect && (!existing || existing.disconnectedAt)) {
      throw new AgentConnectionError('Active connection not found', 404);
    }
    if (!disconnect && existing && !existing.disconnectedAt) {
      throw new AgentConnectionError('Already connected', 409);
    }
    const event = disconnect ? 'connection.disconnected' : 'connection.accepted';
    // Owner signs the exact one-use intent; the node witnesses the verified proof.
    const audit = await prepareMechanicalAttestation({
      type: event, subjectDid: didB, contextType: 'connection', contextId: dmDid(didA, didB),
      payload: {
        didA, didB, brokerDid: owner.id, actorDid: identity.id,
        action: disconnect ? 'disconnect' : 'connect', ownerProof,
      },
    });
    const now = new Date();
    if (disconnect) {
      await tx.update(connections).set({ disconnectedAt: now }).where(where);
    } else {
      await tx.insert(connections).values({ didA, didB, connectedAt: now })
        .onConflictDoUpdate({ target: [connections.didA, connections.didB], set: { disconnectedAt: null, connectedAt: now } });
      await connectionSystemMessage(tx, pair, owner, audit.id, audit.issuerDid, now);
    }
    await tx.insert(attestations).values(audit);
    return { didA, didB, brokerDid: owner.id, connected: !disconnect, attestationId: audit.id };
  });
}

async function connectionSystemMessage(
  tx: Executor, [didA, didB]: [string, string],
  owner: { id: string; handle: string | null; name: string | null },
  attestationId: string, systemDid: string, now: Date,
) {
  const conversationDid = dmDid(didA, didB);
  const ownerLabel = owner.handle ? `@${owner.handle}` : owner.name || owner.id;
  await tx.insert(conversationsV2).values({ did: conversationDid, type: 'dm', createdBy: didA })
    .onConflictDoNothing();
  await tx.insert(conversationMembers).values([didA, didB].map(memberDid => ({
    conversationDid, memberDid, role: 'member',
  }))).onConflictDoNothing();
  await tx.insert(messagesV2).values({
    id: generateId('msg'), conversationDid, fromDid: systemDid, contentType: 'system',
    content: {
      type: 'system', event: 'agents_connected', actorDid: owner.id, didA, didB, attestationId,
      text: `Connected by ${ownerLabel}. You can now DM each other.`,
    },
  });
  await tx.update(conversationsV2).set({ lastMessageAt: now, updatedAt: now })
    .where(eq(conversationsV2.did, conversationDid));
}

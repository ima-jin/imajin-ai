import { and, eq, isNull, or } from 'drizzle-orm';
import { db, identities, identityMembers, agentProvisions, challenges, attestations } from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { generateChallenge, verifySignature } from './crypto';
import { requireOwnerPrincipal } from './agent-owner-principal';
import { InstanceError } from './instance-registry';
import { AGENT_CLAIM_PURPOSE, IMAJIN_AGENT_DID, matchesAgentClaim } from './agent-owner-claim-contract';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ClaimInput = { action: 'challenge'; agentDid: string }
  | { action: 'claim'; challengeId: string; humanSignature: string; agentSignature: string };

/** Sign the same JSON timestamp values that the attestation store will retain. */
function membershipSnapshot(row?: typeof identityMembers.$inferSelect) {
  return row ? { ...row, addedAt: row.addedAt?.toISOString() ?? null, removedAt: row.removedAt?.toISOString() ?? null } : null;
}

function claimInput(raw: unknown): ClaimInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InstanceError('JSON object required', 400);
  const input = raw as Record<string, unknown>;
  const fields = input.action === 'challenge' ? ['action', 'agentDid']
    : ['action', 'challengeId', 'humanSignature', 'agentSignature'];
  if (Object.keys(input).some(key => !fields.includes(key))) throw new InstanceError('Unknown claim field', 400);
  if (input.action === 'challenge') {
    if (typeof input.agentDid !== 'string' || !IMAJIN_AGENT_DID.test(input.agentDid)) {
      throw new InstanceError('agentDid must be an Imajin DID', 400);
    }
    return { action: 'challenge', agentDid: input.agentDid };
  }
  if (input.action !== 'claim') throw new InstanceError('action must be challenge or claim', 400);
  if (typeof input.challengeId !== 'string' || !/^agentclaim_[A-Za-z0-9_-]{1,128}$/.test(input.challengeId)) {
    throw new InstanceError('Kernel-issued claim challenge required', 400);
  }
  if (typeof input.humanSignature !== 'string' || !/^[a-f0-9]{128}$/i.test(input.humanSignature)) {
    throw new InstanceError('Human signature required', 400);
  }
  if (typeof input.agentSignature !== 'string' || !/^[a-f0-9]{128}$/i.test(input.agentSignature)) {
    throw new InstanceError('Agent countersignature required', 400);
  }
  return { action: 'claim', challengeId: input.challengeId,
    humanSignature: input.humanSignature, agentSignature: input.agentSignature };
}

async function selfOwnedAgent(tx: Transaction, agentDid: string) {
  // Same identity lock as owner binding and lifecycle: absence of a provision is not a lock.
  const [agent] = await tx.select().from(identities).where(eq(identities.id, agentDid)).for('update');
  if (agent?.scope !== 'actor' || !['agent', 'presence'].includes(agent.subtype ?? '') || agent.suspendedAt) {
    throw new InstanceError('Active agent or presence DID required', 404);
  }
  const owners = await tx.select().from(identityMembers).where(and(
    eq(identityMembers.identityDid, agentDid), eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt),
  )).for('update');
  if (owners.length !== 1 || owners[0].memberDid !== agentDid) {
    throw new InstanceError('Only an exclusively self-owned agent may be claimed', 409);
  }
  const provisions = await tx.select({ id: agentProvisions.id }).from(agentProvisions)
    .where(eq(agentProvisions.agentDid, agentDid)).limit(1);
  const history = await tx.select({ id: attestations.id }).from(attestations).where(and(
    eq(attestations.subjectDid, agentDid), or(eq(attestations.contextType, 'agent.instance'),
      eq(attestations.type, 'identity.owner.transferred'), eq(attestations.type, 'agent.adopted')),
  )).limit(1);
  if (provisions.length || history.length) throw new InstanceError('Provision or ownership history already exists', 409);
  return { agent, selfOwner: owners[0] };
}

async function prepareClaim(tx: Transaction, ownerDid: string, actorDid: string, agentDid: string) {
  await selfOwnedAgent(tx, agentDid);
  await requireOwnerPrincipal(tx, ownerDid, actorDid);
  const challengeId = generateId('agentclaim');
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  const message = JSON.stringify({
    purpose: AGENT_CLAIM_PURPOSE, challengeId, agentDid, ownerDid, actorDid,
    nonce: generateChallenge(), expiresAt: expiresAt.toISOString(),
  });
  // Never admissible as a login challenge.
  await tx.insert(challenges).values({ id: challengeId, identityId: null, challenge: message, expiresAt });
  return { challengeId, message, actorDid, expiresAt: expiresAt.toISOString() };
}

async function completeClaim(
  tx: Transaction, ownerDid: string, actorDid: string, input: Extract<ClaimInput, { action: 'claim' }>,
) {
  const [proof] = await tx.select().from(challenges).where(eq(challenges.id, input.challengeId)).for('update');
  if (proof?.identityId !== null || proof.usedAt || proof.expiresAt <= new Date()) {
    throw new InstanceError('Claim challenge missing, expired or already used', 403);
  }
  const intent = JSON.parse(proof.challenge);
  const challenge = { challengeId: proof.id, message: proof.challenge, actorDid, expiresAt: proof.expiresAt.toISOString() };
  if (typeof intent.agentDid !== 'string' || !IMAJIN_AGENT_DID.test(intent.agentDid)
    || !matchesAgentClaim(challenge, { agentDid: intent.agentDid, ownerDid, actorDid })) {
    throw new InstanceError('Claim challenge belongs to a different principal', 403);
  }
  const { agent, selfOwner } = await selfOwnedAgent(tx, intent.agentDid);
  const human = await requireOwnerPrincipal(tx, ownerDid, actorDid);
  if (!await verifySignature(proof.challenge, input.humanSignature, human.publicKey)) {
    throw new InstanceError('Invalid current human signature', 403);
  }
  if (!await verifySignature(proof.challenge, input.agentSignature, agent.publicKey)) {
    throw new InstanceError('Invalid current agent countersignature', 403);
  }
  const memberships = await tx.select().from(identityMembers).where(and(
    eq(identityMembers.identityDid, agent.id), eq(identityMembers.memberDid, ownerDid),
  )).for('update');
  if (memberships.length > 1) throw new InstanceError('Ambiguous recipient membership', 409);
  const audit = await prepareMechanicalAttestation({
    type: 'identity.owner.transferred', subjectDid: agent.id, contextId: agent.id, contextType: 'identity',
    payload: {
      source: AGENT_CLAIM_PURPOSE, from: agent.id, to: ownerDid, actorDid,
      previousOwnerMembership: membershipSnapshot(selfOwner),
      previousRecipientMembership: membershipSnapshot(memberships[0]),
      proof: { ...challenge, humanPublicKey: human.publicKey, agentPublicKey: agent.publicKey,
        humanSignature: input.humanSignature, agentSignature: input.agentSignature },
    },
  });
  const now = new Date();
  await tx.update(identityMembers).set({ removedAt: now }).where(and(
    eq(identityMembers.identityDid, agent.id), eq(identityMembers.memberDid, agent.id),
    eq(identityMembers.role, 'owner'), isNull(identityMembers.removedAt),
  ));
  if (memberships.length) {
    await tx.update(identityMembers).set({ role: 'owner', removedAt: null, allowedServices: null }).where(and(
      eq(identityMembers.identityDid, agent.id), eq(identityMembers.memberDid, ownerDid),
    ));
  } else {
    await tx.insert(identityMembers).values({
      identityDid: agent.id, memberDid: ownerDid, role: 'owner', addedBy: actorDid, addedVia: 'claim',
    });
  }
  await tx.insert(attestations).values(audit);
  await tx.update(challenges).set({ usedAt: now }).where(eq(challenges.id, proof.id));
  return { agentDid: agent.id, ownerDid, state: 'claimed' as const, attestationId: audit.id };
}

/** No mutation until both current keys approve one fresh, principal-bound challenge. */
export function claimSelfOwnedAgent(ownerDid: string, actorDid: string, raw: unknown) {
  const input = claimInput(raw);
  return db.transaction(async tx => input.action === 'challenge'
    ? prepareClaim(tx, ownerDid, actorDid, input.agentDid)
    : completeClaim(tx, ownerDid, actorDid, input));
}

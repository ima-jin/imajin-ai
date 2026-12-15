import { and, count, eq, isNull, like } from 'drizzle-orm';
import { db, attestations, conversationsV2, conversationMembers, pods } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { findDmPodPair } from './dm-pod-membership';

/**
 * Data repair only: never rewrites conversations, messages or existing members,
 * and never invokes notification delivery. Each repair and its signed evidence
 * commit together. Re-running skips conversations that already have two rows.
 */
export async function repairSingleMemberDms(): Promise<number> {
  const candidates = await db.select({ did: conversationsV2.did }).from(conversationsV2)
    .innerJoin(conversationMembers, eq(conversationMembers.conversationDid, conversationsV2.did))
    .where(and(eq(conversationsV2.type, 'dm'), like(conversationsV2.did, 'did:imajin:dm:%')))
    .groupBy(conversationsV2.did).having(eq(count(conversationMembers.id), 1));
  let repaired = 0;
  for (const candidate of candidates) {
    if (await repairSingleMemberDm(candidate.did)) repaired += 1;
  }
  return repaired;
}

async function repairSingleMemberDm(conversationDid: string): Promise<boolean> {
  return db.transaction(async tx => {
    // Serialize repair attempts without touching the existing conversation.
    await tx.select({ did: conversationsV2.did }).from(conversationsV2)
      .where(eq(conversationsV2.did, conversationDid)).for('update');
    const members = await tx.select().from(conversationMembers)
      .where(eq(conversationMembers.conversationDid, conversationDid)).for('update');
    if (members.length !== 1 || members[0].leftAt) return false;
    const pair = await findDmPodPair(conversationDid, members[0].memberDid, tx);
    if (!pair) return false;
    const inserted = await tx.insert(conversationMembers).values({
      conversationDid, memberDid: pair.recipientDid, role: 'member',
    }).onConflictDoNothing().returning();
    if (inserted.length === 0) return false;
    await tx.update(pods).set({ conversationDid }).where(and(eq(pods.id, pair.podId), isNull(pods.conversationDid)));
    await tx.insert(attestations).values(await prepareMechanicalAttestation({
      type: 'chat.dm.membership.repaired', subjectDid: pair.recipientDid,
      contextType: 'conversation', contextId: conversationDid,
      payload: { conversationDid, podId: pair.podId, memberDid: pair.recipientDid, existingMemberDid: pair.senderDid },
    }));
    return true;
  });
}

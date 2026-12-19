import { and, eq, gt, isNull } from 'drizzle-orm';
import { resolveActingDid, type Identity } from '@imajin/auth';
import { db, attestations, channelLinks, channelLinkTokens } from '@/src/db';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';
import { generateId } from '@/src/lib/kernel/id';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { requirePersonalChannelOwner } from './channel-speaker';

type Challenge = typeof channelLinkTokens.$inferSelect;

async function ownerLinkAttestation(type: 'channel.link.requested' | 'channel.link.created', challenge: Pick<Challenge, 'id' | 'appDid' | 'expectedOwnerDid' | 'channel'>, linkId?: string) {
  const node = getNodeSigningIdentity();
  return prepareMechanicalAttestation({
    type, subjectDid: challenge.expectedOwnerDid!, contextId: challenge.id, contextType: 'channel_link',
    payload: { botDid: challenge.appDid, ownerDid: challenge.expectedOwnerDid, channel: challenge.channel, ...(linkId ? { linkId } : {}) },
  }, undefined, { issuerDid: node.senderDid, privateKey: node.privateKeyHex });
}

/** The bearer and external sender id never enter signed audit payloads. */
export async function mintPersonalChannelChallenge(challenge: typeof channelLinkTokens.$inferInsert) {
  const proof = await ownerLinkAttestation('channel.link.requested', {
    ...challenge, expectedOwnerDid: challenge.expectedOwnerDid ?? null,
  });
  await db.transaction(async tx => {
    await requirePersonalChannelOwner(challenge.appDid, challenge.expectedOwnerDid!, tx);
    await tx.insert(channelLinkTokens).values(challenge);
    await tx.insert(attestations).values(proof);
  });
}

/** Both approval transports share the same effective-identity and live-owner gate. */
export async function approvePersonalChannelLink(challengeId: string, identity: Identity, scopes: string[]) {
  return db.transaction(async tx => {
    const [challenge] = await tx.select().from(channelLinkTokens).where(and(
      eq(channelLinkTokens.id, challengeId), isNull(channelLinkTokens.consumedAt),
      gt(channelLinkTokens.expiresAt, new Date()),
    )).limit(1).for('update');
    if (!challenge?.expectedOwnerDid) throw new ExternalMcpError(400, 'Link token is invalid, expired, or already used');
    if (identity.scope !== 'actor' || identity.subtype !== 'human' || identity.actingFor
      || identity.id !== challenge.expectedOwnerDid
      || resolveActingDid(identity) !== challenge.expectedOwnerDid) {
      throw new ExternalMcpError(403, 'Approve as the personal owner of this bot');
    }
    await requirePersonalChannelOwner(challenge.appDid, challenge.expectedOwnerDid, tx);
    if (scopes.length !== 1 || scopes[0] !== 'channel:speaker') {
      throw new ExternalMcpError(400, 'Personal owner links require channel:speaker');
    }
    const did = challenge.expectedOwnerDid;
    const [link] = await tx.insert(channelLinks).values({
      id: generateId('cl'), channel: challenge.channel, channelUid: challenge.channelUid,
      did, appDid: challenge.appDid, scopes, status: 'active',
    }).onConflictDoUpdate({
      target: [channelLinks.channel, channelLinks.channelUid, channelLinks.appDid],
      set: { did, scopes, status: 'active', revokedAt: null },
    }).returning({ id: channelLinks.id });
    const proof = await ownerLinkAttestation('channel.link.created', challenge, link.id);
    await tx.update(channelLinkTokens).set({ consumedAt: new Date(), consumedBy: did })
      .where(eq(channelLinkTokens.id, challenge.id));
    await tx.insert(attestations).values(proof);
    return link.id;
  });
}

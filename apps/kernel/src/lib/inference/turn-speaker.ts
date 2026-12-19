import { and, eq, isNull } from 'drizzle-orm';
import { createLogger } from '@imajin/logger';
import { canonicalize, crypto } from '@imajin/auth';
import { db, attestations, identities, messagesV2, conversationMembers } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { isAgentCapableSubtype } from '@/src/lib/kernel/connection-principal-policy';
import type { ConnectionCaller } from '@/src/lib/kernel/connection-principal-policy';

const log = createLogger('kernel:inference:speaker');
export const SPEAKER_MAX_AGE_MS = 15 * 60_000;
const RECEIPT_TYPE = 'inference.channel-speaker';
export interface VerifiedTurnSpeaker { speakerDid: string; speakerReferenceId: string }
export type InferenceKeySource = 'speaker_personal' | 'agent_own' | 'speaker_org_grant' | 'org';
export interface TurnAttribution {
  speakerDid?: string;
  speakerReferenceId?: string;
  keySource?: InferenceKeySource;
}

function recent(when: Date | null): boolean {
  const age = when ? Date.now() - when.getTime() : Number.NaN;
  return age >= 0 && age <= SPEAKER_MAX_AGE_MS;
}

export async function isHuman(did: string): Promise<boolean> {
  const [person] = await db.select().from(identities).where(eq(identities.id, did)).limit(1);
  return person?.scope === 'actor' && person.subtype === 'human' && !person.suspendedAt;
}

/** Only the admitted channel lookup may issue this opaque, non-secret reference. */
export async function issueChannelSpeakerReceipt(botDid: string, orgDid: string, speakerDid: string, channel: string, channelUid: string) {
  if (!await isHuman(speakerDid)) return null;
  const node = getNodeSigningIdentity();
  const row = await prepareMechanicalAttestation({
    type: RECEIPT_TYPE, subjectDid: speakerDid, contextId: botDid, contextType: RECEIPT_TYPE,
    payload: { botDid, orgDid, channel, channelUid },
  }, undefined, { issuerDid: node.senderDid, privateKey: node.privateKeyHex });
  await db.insert(attestations).values(row);
  return row.id;
}

async function chatSpeaker(id: string, agentDid: string): Promise<string | undefined> {
  const [message] = await db.select().from(messagesV2).where(and(
    eq(messagesV2.id, id), isNull(messagesV2.deletedAt),
  )).limit(1);
  if (!message || !recent(message.createdAt) || message.composedBy) return;
  const [membership] = await db.select().from(conversationMembers).where(and(
    eq(conversationMembers.conversationDid, message.conversationDid),
    eq(conversationMembers.memberDid, agentDid), isNull(conversationMembers.leftAt),
  )).limit(1);
  return membership && await isHuman(message.fromDid) ? message.fromDid : undefined;
}

async function channelSpeaker(id: string, agentDid: string, orgDid?: string): Promise<string | undefined> {
  const [row] = await db.select().from(attestations).where(and(
    eq(attestations.id, id), eq(attestations.type, RECEIPT_TYPE), isNull(attestations.revokedAt),
  )).limit(1);
  if (!row || !recent(row.issuedAt) || row.contextId !== agentDid || row.contextType !== RECEIPT_TYPE) return;
  const payload = row.payload as Record<string, unknown>;
  if (!orgDid || payload.botDid !== agentDid || payload.orgDid !== orgDid
    || typeof payload.channel !== 'string' || typeof payload.channelUid !== 'string') return;
  const node = getNodeSigningIdentity();
  if (row.issuerDid !== node.senderDid || !crypto.verifySync(row.signature, canonicalize({
    subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
    context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
  }), node.senderPubkey)) return;
  // Re-read both the channel binding and org standing, never cache admission.
  const { resolveChannelSpeaker } = await import('@/src/lib/auth/channel-speaker');
  const current = await resolveChannelSpeaker(agentDid, orgDid, payload.channel, payload.channelUid);
  return current.admitted && current.did === row.subjectDid && await isHuman(row.subjectDid) ? row.subjectDid : undefined;
}

async function delegatedSpeaker(caller: ConnectionCaller): Promise<VerifiedTurnSpeaker | undefined> {
  if (!caller.actingFor || caller.actingFor === caller.actorDid || !await isHuman(caller.actingFor)) return;
  const { introspectGrant } = await import('@/src/lib/auth/grants');
  const grant = await introspectGrant({
    agentDid: caller.actorDid, delegatorDid: caller.actingFor, targetDid: caller.actingFor,
    capability: 'intent-capture:write',
  });
  return grant.authorized && grant.grantId
    ? { speakerDid: caller.actingFor, speakerReferenceId: grant.grantId } : undefined;
}

/** Failure is no speaker, never a broken inference turn. Log once without caller-supplied values. */
export async function resolveTurnSpeaker(
  reference: unknown, caller: ConnectionCaller, orgDid?: string,
): Promise<VerifiedTurnSpeaker | undefined> {
  try {
    const [actor] = await db.select().from(identities).where(eq(identities.id, caller.actorDid)).limit(1);
    if (!actor || actor.suspendedAt || !isAgentCapableSubtype(actor.subtype)) return;
    const delegated = caller.actingFor && caller.actingFor !== orgDid ? await delegatedSpeaker(caller) : undefined;
    if (reference === null || reference === undefined) {
      return delegated;
    }
    if (typeof reference !== 'string' || !/^(msg|att)_[a-zA-Z0-9_-]{1,150}$/.test(reference)) throw new Error('invalid-reference');
    const speakerDid = reference.startsWith('msg_')
      ? await chatSpeaker(reference, caller.actorDid)
      : await channelSpeaker(reference, caller.actorDid, orgDid ?? caller.actingAs);
    if (!speakerDid || (caller.actingFor && caller.actingFor !== orgDid && speakerDid !== delegated?.speakerDid)) throw new Error('unverified-reference');
    return { speakerDid, speakerReferenceId: reference };
  } catch {
    log.warn({}, 'Unverifiable turn speaker reference; continuing without speaker');
    return undefined;
  }
}

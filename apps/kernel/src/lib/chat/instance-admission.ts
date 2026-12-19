import { and, eq, isNull } from 'drizzle-orm';
import { db, attestations, conversationMembers } from '@/src/db';
import { instanceBindings } from '@/src/lib/auth/instance-bindings';
import { isActiveGroupMember } from '@/src/lib/auth/group-membership';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { dmDid, parseConversationDid } from './conversation-did';
import { findDmPodPair } from './dm-pod-membership';

export const INSTANCE_MEMBERSHIP_REQUIRED = 'Only current members of the owning organization can message this agent.';

interface InstanceAdmissionInput {
  conversationDid: string;
  requestedDid: string;
  senderDid: string;
  /** Trusted authenticated member, never a request-body selector. */
  memberDid?: string;
  recipientDid?: string | null;
}

type Refusal = { ok: false; status: number; error: string };

/** Resolve stored participants too: an existing thread or a false recipient is not authority. */
async function recipients(input: InstanceAdmissionInput): Promise<string[] | null> {
  const members = await db.select({ did: conversationMembers.memberDid }).from(conversationMembers).where(and(
    eq(conversationMembers.conversationDid, input.conversationDid), isNull(conversationMembers.leftAt),
  ));
  const candidates = new Set([input.requestedDid, input.recipientDid, ...members.map(member => member.did)]);
  if (parseConversationDid(input.conversationDid).type === 'dm') {
    // A one-way hash without a provable counterparty must never bypass admission.
    const matched = [...candidates].some(did => did && did !== input.senderDid
      && dmDid(input.senderDid, did) === input.conversationDid);
    if (!matched) {
      const pair = await findDmPodPair(input.conversationDid, input.senderDid);
      if (!pair) return null;
      candidates.add(pair.recipientDid);
    }
  }
  return [...candidates].filter((did): did is string => !!did && did !== input.senderDid);
}

/** No cached membership or registry decision; run before every message write/event/broadcast. */
export async function admitInstanceMessage(input: InstanceAdmissionInput): Promise<{ ok: true } | Refusal> {
  const targets = await recipients(input);
  if (!targets) return { ok: false, status: 400, error: 'recipientDid required or does not match conversation' };
  for (const agentDid of targets) {
    const bindings = await instanceBindings({ agentDid });
    for (const binding of bindings) {
      const memberDid = input.memberDid ?? input.senderDid;
      const sameContext = input.senderDid === memberDid || input.senderDid === binding.ownerDid;
      if (sameContext && await isActiveGroupMember(binding.ownerDid, memberDid)) continue;
      // Await durable evidence; never store rejected content or notify the instance.
      const record = await prepareMechanicalAttestation({
        subjectDid: agentDid, type: 'chat.instance.refused',
        contextId: input.conversationDid, contextType: 'chat.instance',
        payload: { senderDid: input.senderDid, memberDid, agentDid, ownerDid: binding.ownerDid,
          reason: 'membership_required' },
      });
      await db.insert(attestations).values(record);
      return { ok: false, status: 403, error: INSTANCE_MEMBERSHIP_REQUIRED };
    }
  }
  return { ok: true };
}

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, pods, podMembers } from '@/src/db';
import { dmDid, parseConversationDid } from './conversation-did';

type Executor = Pick<typeof db, 'select'>;
export type DmPodPair = { podId: string; senderDid: string; recipientDid: string };

/**
 * Hashes are one-way. Only consider the sender's own active personal pods,
 * require exactly two active members including the owner, then rederive the
 * canonical DID. A stored conversation link alone is never proof of a pair.
 */
export async function findDmPodPair(
  conversationDid: string,
  senderDid: string,
  executor: Executor = db,
): Promise<DmPodPair | null> {
  const ownPods = executor.select({ podId: podMembers.podId }).from(podMembers)
    .where(and(eq(podMembers.did, senderDid), isNull(podMembers.removedAt)));
  const rows = await executor.select({
    podId: pods.id, ownerDid: pods.ownerDid, conversationDid: pods.conversationDid, did: podMembers.did,
  }).from(pods).innerJoin(podMembers, eq(podMembers.podId, pods.id)).where(and(
    eq(pods.type, 'personal'), inArray(pods.id, ownPods), isNull(podMembers.removedAt),
  )).orderBy(pods.id);
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const members = grouped.get(row.podId) ?? [];
    members.push(row);
    grouped.set(row.podId, members);
  }
  for (const members of grouped.values()) {
    const pair = matchingPair(members, conversationDid, senderDid);
    if (pair) return pair;
  }
  return null;
}

function matchingPair(
  members: { podId: string; ownerDid: string; conversationDid: string | null; did: string }[],
  conversationDid: string,
  senderDid: string,
): DmPodPair | null {
  if (members.length !== 2 || !members.some(member => member.did === senderDid)) return null;
  const [first, second] = members;
  if (first.did === second.did || !members.some(member => member.did === first.ownerDid)) return null;
  if (first.conversationDid && first.conversationDid !== conversationDid) return null;
  const recipientDid = first.did === senderDid ? second.did : first.did;
  return dmDid(senderDid, recipientDid) === conversationDid
    ? { podId: first.podId, senderDid, recipientDid }
    : null;
}

export type DmSendRecipient =
  | { ok: true; recipientDid: string | null }
  | { ok: false; status: 400; error: string };

/** Resolve before any conversation or message writes, including legacy single-member DMs. */
export async function resolveDmSendRecipient(
  conversationDid: string, senderDid: string, recipientDid: unknown,
): Promise<DmSendRecipient> {
  if (recipientDid != null && (typeof recipientDid !== 'string' || !recipientDid.startsWith('did:'))) {
    return { ok: false, status: 400, error: 'Invalid recipientDid' };
  }
  if (parseConversationDid(conversationDid).type !== 'dm' || recipientDid) {
    return { ok: true, recipientDid: recipientDid as string | null ?? null };
  }
  const pair = await findDmPodPair(conversationDid, senderDid);
  return pair
    ? { ok: true, recipientDid: pair.recipientDid }
    : { ok: false, status: 400, error: 'recipientDid required' };
}

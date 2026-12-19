import { NextRequest } from 'next/server';
import { createLogger } from '@imajin/logger';
import { publish } from '@imajin/bus';
import { eq, and, desc, lt, isNull, inArray } from 'drizzle-orm';

const log = createLogger('kernel');
import { db, conversationsV2, messagesV2, messageReactionsV2, identities } from '@/src/db';
import { requireAuth, isVerifiedTier, canonicalize, crypto as authCrypto, resolveActingDid, resolveComposedBy } from '@imajin/auth';
import { jsonResponse, errorResponse, generateId } from '@/src/lib/kernel/utils';
import { corsOptions, corsHeaders } from "@/src/lib/kernel/cors";
import {
  ensureConversation,
  ensureDmMembers,
  resolvePreviewText,
  triggerLinkUnfurl,
} from '@/src/lib/chat/message-helpers';
import { resolveDmConversationTarget } from '@/src/lib/chat/dm-guard';
import { resolveDmSendRecipient } from '@/src/lib/chat/dm-pod-membership';

import { checkAccess } from '@/src/lib/kernel/access';
import { getChainByImajinDid } from '@/src/lib/auth/dfos';
import { verifyChain } from '@imajin/dfos';
import { processMentions } from '@/src/lib/chat/mentions';
import { notifyMessageRecipients } from '@/src/lib/chat/notify-message';

/**
 * Sign a message payload with the node's platform key.
 * Only signs for chain-verified identities. Best-effort: returns null on failure.
 */
async function signMessagePayload(fromDid: string, payload: string): Promise<string | null> {
  const privateKey = process.env.AUTH_PRIVATE_KEY;
  if (!privateKey) return null;

  try {
    const chain = await getChainByImajinDid(fromDid);
    if (!chain) return null;

    const verified = await verifyChain(chain.log as string[]);
    if (verified.isDeleted || verified.authKeys.length === 0) return null;

    return authCrypto.signSync(payload, privateKey);
  } catch {
    return null;
  }
}

async function verifyDidAccess(requesterDid: string, targetDid: string): Promise<boolean> {
  const result = await checkAccess(requesterDid, targetDid);
  return result.allowed;
}

/**
 * OPTIONS /api/d/:did/messages - CORS preflight
 */
export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

/**
 * GET /api/d/:did/messages - Paginated messages for a DID-keyed conversation
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ did: string }> }
) {
  const cors = corsHeaders(request);
  const authResult = await requireAuth(request);
  if ('error' in authResult) {
    return errorResponse(authResult.error, authResult.status, cors);
  }

  const { did } = await params;

  // Verify access
  const hasAccess = await verifyDidAccess(resolveActingDid(authResult.identity), did);
  if (!hasAccess) {
    return errorResponse('Access denied', 403, cors);
  }

  // Pagination
  const url = new URL(request.url);
  const limit = Math.min(Number.parseInt(url.searchParams.get('limit') || '50'), 100);
  const before = url.searchParams.get('before');

  try {
    let query = db
      .select()
      .from(messagesV2)
      .where(
        and(
          eq(messagesV2.conversationDid, did),
          isNull(messagesV2.deletedAt)
        )
      )
      .orderBy(desc(messagesV2.createdAt))
      .limit(limit);

    if (before) {
      const cursorMessage = await db.query.messagesV2.findFirst({
        where: eq(messagesV2.id, before),
      });
      if (cursorMessage?.createdAt) {
        query = db
          .select()
          .from(messagesV2)
          .where(
            and(
              eq(messagesV2.conversationDid, did),
              isNull(messagesV2.deletedAt),
              lt(messagesV2.createdAt, cursorMessage.createdAt)
            )
          )
          .orderBy(desc(messagesV2.createdAt))
          .limit(limit);
      }
    }

    const result = await query;

    // Fetch reactions for these messages
    const messageIds = result.map(m => m.id);
    const reactions = messageIds.length > 0
      ? await db
          .select()
          .from(messageReactionsV2)
          .where(inArray(messageReactionsV2.messageId, messageIds))
      : [];

    // Group reactions by messageId
    const reactionsByMessage = reactions.reduce<Record<string, typeof reactions>>((acc, r) => {
      if (!acc[r.messageId]) acc[r.messageId] = [];
      acc[r.messageId].push(r);
      return acc;
    }, {});

    // Fetch sender identity subtypes
    const senderDids = Array.from(new Set(result.map(m => m.fromDid)));
    const senderIdentities = senderDids.length > 0
      ? await db
          .select({ id: identities.id, subtype: identities.subtype })
          .from(identities)
          .where(inArray(identities.id, senderDids))
      : [];
    const subtypeByDid = new Map(senderIdentities.map(i => [i.id, i.subtype]));

    const messagesWithReactions = result.reverse().map(m => ({
      ...m,
      senderSubtype: subtypeByDid.get(m.fromDid) || null,
      reactions: reactionsByMessage[m.id] || [],
    }));

    return jsonResponse({
      messages: messagesWithReactions,
      hasMore: result.length === limit,
    }, 200, cors);
  } catch (error) {
    log.error({ err: String(error) }, 'Failed to get messages');
    return errorResponse('Failed to get messages', 500, cors);
  }
}

/**
 * POST /api/d/:did/messages - Send a message to a DID-keyed conversation
 *
 * Cognitive complexity: 14 (≤ 15)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ did: string }> }
) {
  const cors = corsHeaders(request);
  const authResult = await requireAuth(request);
  if ('error' in authResult) {
    return errorResponse(authResult.error, authResult.status, cors);
  }

  const { identity } = authResult;
  const effectiveDid = resolveActingDid(identity);
  // Dual attribution (#1673): the human keeps `fromDid`, but if an agent typed
  // this under X-Acting-For delegation, its DID goes on the record too.
  const composedBy = resolveComposedBy(identity);
  const { did: requestedDid } = await params;

  // Soft DIDs cannot send messages — they must verify their account first
  if (!isVerifiedTier(identity.tier)) {
    return errorResponse('Please verify your account to send messages', 403, cors);
  }

  try {
    const body = await request.json();
    const { content, replyToMessageId, mediaType, mediaPath, mediaAssetId, mediaMeta, conversationName } = body;
    const recipient = await resolveDmSendRecipient(requestedDid, effectiveDid, body.recipientDid);
    if (!recipient.ok) return errorResponse(recipient.error, recipient.status, cors);
    const { recipientDid } = recipient;

    // Canonical DM key + connection gate (#1649, #855). Everything downstream
    // uses the resolved DID, never the raw URL param.
    const target = await resolveDmConversationTarget({
      conversationDid: requestedDid,
      senderDid: effectiveDid,
      memberDid: identity.actingFor ?? identity.id,
      recipientDid: recipientDid ?? null,
    });
    if (!target.ok) {
      return errorResponse(target.error, target.status, cors);
    }
    const did = target.conversationDid;

    // Verify access
    const hasAccess = await verifyDidAccess(effectiveDid, did);
    if (!hasAccess) {
      return errorResponse('Access denied', 403, cors);
    }

    if (!content || typeof content !== 'object') {
      return errorResponse('content is required and must be an object', 400, cors);
    }

    const contentType = body.contentType || content.type || 'text';
    const validContentTypes = ['text', 'system', 'media', 'voice', 'location'];
    if (!validContentTypes.includes(contentType)) {
      return errorResponse(`Invalid contentType: ${contentType}`, 400, cors);
    }

    // Auto-create conversation (if needed) and track sender as member
    await ensureConversation(did, effectiveDid, conversationName ?? null, recipientDid ?? null);

    // For DMs: ensure the other participant is also tracked
    await ensureDmMembers(did, effectiveDid, recipientDid ?? null);

    // Validate reply if provided
    let replyToDid: string | null = null;
    if (replyToMessageId) {
      const replyMessage = await db.query.messagesV2.findFirst({
        where: and(
          eq(messagesV2.id, replyToMessageId),
          eq(messagesV2.conversationDid, did)
        ),
      });
      if (!replyMessage) {
        return errorResponse('Reply message not found', 404, cors);
      }
      replyToDid = replyMessage.fromDid;
    }

    const messageId = generateId('msg');
    const createdAt = new Date();

    // Sign if sender has chain identity — best-effort, never blocks delivery
    const signaturePayload = canonicalize({
      conversationDid: did,
      content,
      fromDid: effectiveDid,
      createdAt: createdAt.toISOString(),
    });
    const signature = await signMessagePayload(effectiveDid, signaturePayload);

    await db.insert(messagesV2).values({
      id: messageId,
      conversationDid: did,
      fromDid: effectiveDid,
      composedBy,
      content,
      contentType,
      replyToDid,
      replyToMessageId: replyToMessageId || null,
      mediaType: mediaType || null,
      mediaPath: mediaPath || null,
        mediaAssetId: mediaAssetId || null,
      mediaMeta: mediaMeta || null,
      createdAt,
      signature,
    });

    // Update lastMessageAt
    await db
      .update(conversationsV2)
      .set({ lastMessageAt: new Date(), updatedAt: new Date() })
      .where(eq(conversationsV2.did, did));

    const message = await db.query.messagesV2.findFirst({
      where: eq(messagesV2.id, messageId),
    });

    // Enrich with sender identity subtype
    let senderSubtype: string | null = null;
    let senderName = effectiveDid.slice(0, 16);
    if (message) {
      const [senderIdentity] = await db
        .select({ subtype: identities.subtype, handle: identities.handle, name: identities.name })
        .from(identities)
        .where(eq(identities.id, effectiveDid))
        .limit(1);
      senderSubtype = senderIdentity?.subtype ?? null;
      senderName = senderIdentity?.handle || senderIdentity?.name || senderName;
    }
    const enrichedMessage = message ? { ...message, senderSubtype } : null;

    publish('message.send', { issuer: effectiveDid, subject: effectiveDid, scope: 'chat', payload: { conversationDid: did, messageId } }).catch(() => {});

    // Broadcast via WebSocket
    if (enrichedMessage) {
      const port = process.env.PORT || '3007';
      fetch(`http://localhost:${port}/__ws_broadcast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: did, message: enrichedMessage }),
      }).catch(() => {});
    }

    // Detect and notify @mentions — fire and forget
    processMentions({
      conversationDid: did,
      messageId,
      senderDid: effectiveDid,
      senderName,
      content,
    });

    // Notify conversation participants about the new message — fire and forget
    notifyMessageRecipients({
      conversationDid: did,
      senderDid: effectiveDid,
      senderName,
      messagePreview: resolvePreviewText(content),
    });

    // Unfurl link previews async — don't block the response
    triggerLinkUnfurl(enrichedMessage ?? message ?? null, content, contentType, did, messageId);

    return jsonResponse({ message: enrichedMessage ?? message }, 201, cors);
  } catch (error) {
    log.error({ err: String(error) }, 'Failed to send message');
    return errorResponse('Failed to send message', 500, cors);
  }
}

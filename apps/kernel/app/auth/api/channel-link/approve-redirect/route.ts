import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { publish } from '@imajin/bus';
import { db, channelLinkTokens, channelLinks } from '@/src/db';
import { and, eq, isNull, gt } from 'drizzle-orm';
import { generateId } from '@/src/lib/kernel/id';
import { createLogger } from '@imajin/logger';
import { resolveApprovalDid } from '@/src/lib/auth/channel-link-approval';
import { approvePersonalChannelLink } from '@/src/lib/auth/personal-channel-link';
import { channelLinkError, CHANNEL_LINK_HEADERS } from '@/src/lib/auth/channel-speaker';
import { publicOrigin } from '@/src/lib/http/public-origin';
import { sanitizeReturnTo } from '@/src/lib/kernel/oauth-return-to';

const log = createLogger('kernel');

function approvalFailureRedirect(
  request: NextRequest, returnTo: string, challenge: typeof channelLinkTokens.$inferSelect, error: unknown,
) {
  if (challenge.expectedOwnerDid) {
    const target = new URL(`/auth/channel-link/${encodeURIComponent(challenge.token)}`, publicOrigin(request));
    target.searchParams.set('error', channelLinkError(error).error);
    return NextResponse.redirect(target, { status: 303, headers: CHANNEL_LINK_HEADERS });
  }
  log.error({ err: String(error) }, 'Failed to approve channel link');
  return NextResponse.redirect(new URL(`${returnTo}?error=server+error`, publicOrigin(request)));
}

/**
 * POST /auth/api/channel-link/approve-redirect
 *
 * Form-action handler for the approval page — accepts multipart/form-data
 * or application/x-www-form-urlencoded, then redirects back to the page.
 *
 * The JSON API equivalent is POST /auth/api/channel-link/approve.
 */
export async function POST(request: NextRequest) {
  const authResult = await requireAuth(request);
  if ('error' in authResult) {
    // /auth/login only reads `next=`, and `/auth` (the Identity Hub) never
    // consumed `redirect=` — this stranded the user on the homepage instead
    // of returning them to the approval flow (#1797).
    return NextResponse.redirect(new URL('/auth/login?next=/auth/settings', publicOrigin(request)));
  }
  let tokenValue: string | null = null;
  let returnTo = '/auth/settings';
  let bindAs: unknown;

  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = await request.json().catch(() => ({}));
    tokenValue = typeof body.token === 'string' ? body.token : null;
    returnTo = typeof body.returnTo === 'string' ? body.returnTo : returnTo;
    bindAs = body.bindAs;
  } else {
    const form = await request.formData().catch(() => null);
    tokenValue = form?.get('token')?.toString() ?? null;
    returnTo = form?.get('returnTo')?.toString() ?? returnTo;
    bindAs = form?.get('bindAs') ?? undefined;
  }
  returnTo = sanitizeReturnTo(returnTo) ?? '/auth/settings';

  const binding = resolveApprovalDid(authResult.identity, bindAs);
  if ('error' in binding) {
    const target = new URL(returnTo, publicOrigin(request));
    target.searchParams.set('error', binding.error);
    return NextResponse.redirect(target);
  }
  const { did } = binding;

  if (!tokenValue) {
    return NextResponse.redirect(new URL(`${returnTo}?error=missing+token`, publicOrigin(request)));
  }

  const [linkToken] = await db
    .select()
    .from(channelLinkTokens)
    .where(
      and(
        eq(channelLinkTokens.token, tokenValue),
        isNull(channelLinkTokens.consumedAt),
        gt(channelLinkTokens.expiresAt, new Date())
      )
    )
    .limit(1);

  if (!linkToken) {
    return NextResponse.redirect(new URL(`${returnTo}?error=link+expired+or+used`, publicOrigin(request)));
  }

  const requestedScopes = (linkToken.requestedScopes as string[]) ?? [];
  let linkId = generateId('cl');

  try {
    if (linkToken.expectedOwnerDid) {
      linkId = await approvePersonalChannelLink(linkToken.id, authResult.identity, requestedScopes);
    } else {
      await db
        .insert(channelLinks)
        .values({
          id: linkId,
          channel: linkToken.channel,
          channelUid: linkToken.channelUid,
          did,
          appDid: linkToken.appDid,
          scopes: requestedScopes,
          status: 'active',
        })
        .onConflictDoUpdate({
          target: [channelLinks.channel, channelLinks.channelUid, channelLinks.appDid],
          set: { did, scopes: requestedScopes, status: 'active', revokedAt: null },
        });

      await db
        .update(channelLinkTokens)
        .set({ consumedAt: new Date(), consumedBy: did })
        .where(eq(channelLinkTokens.id, linkToken.id));
    }

    publish('channel.link.created', {
      issuer: did,
      subject: linkToken.appDid,
      scope: 'auth',
      payload: { linkId, channel: linkToken.channel, did, appDid: linkToken.appDid, context_id: linkId, context_type: 'channel_link' },
    }).catch((err: unknown) => log.error({ err: String(err) }, 'channel.link.created emit error'));

    log.info({ linkId, channel: linkToken.channel, did }, 'Channel link approved via form');
  } catch (err) {
    return approvalFailureRedirect(request, returnTo, linkToken, err);
  }

  if (linkToken.expectedOwnerDid) {
    return NextResponse.redirect(new URL(`/auth/channel-link/${encodeURIComponent(tokenValue)}?approved=1`, publicOrigin(request)), {
      status: 303, headers: CHANNEL_LINK_HEADERS,
    });
  }
  return NextResponse.redirect(new URL(returnTo, publicOrigin(request)));
}

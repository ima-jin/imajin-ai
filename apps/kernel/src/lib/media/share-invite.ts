import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import type { FairManifest } from '@imajin/fair';
import { buildPublicUrlAbsolute } from '@imajin/config';
import { db, assets, invites, attestations } from '@/src/db';
import { isUnclaimedStub, tryActivateClaim } from '@/src/lib/auth/claimable-stub';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { getSessionFromCookies } from '@/src/lib/kernel/session';
import { getAllowedDids } from './read-access';
import { recordShareDisclosure } from './share-receipts';
import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');

type Invite = typeof invites.$inferSelect;
type Executor = Pick<typeof db, 'select'>;

/** A reason pointer is never authority: both landing and claim recheck the grant. */
export async function mediaShareAvailable(invite: Invite, executor: Executor = db): Promise<boolean> {
  if (!invite.toDid || !['pending', 'accepted'].includes(invite.status)) return false;
  if (invite.status === 'pending' && invite.expiresAt && new Date(invite.expiresAt) <= new Date()) return false;
  const [asset] = await executor.select().from(assets).where(eq(assets.id, invite.reasonContextId!)).limit(1);
  return asset?.status === 'active' && asset.ownerDid === invite.fromDid
    && getAllowedDids((asset.fairManifest as FairManifest)?.access).includes(invite.toDid);
}

export function mediaShareUrls(invite: Invite) {
  const assetUrl = `${buildPublicUrlAbsolute('kernel')}/media/api/assets/${encodeURIComponent(invite.reasonContextId!)}`;
  const onboardUrl = `${buildPublicUrlAbsolute('auth')}/onboard?invite=${encodeURIComponent(invite.code)}&emailOnly=true&redirect=${encodeURIComponent(assetUrl)}`;
  return { assetUrl, onboardUrl };
}

/** Attach-in-place only. A media delivery is not a social connection or a vouch. */
export async function acceptMediaShare(request: Request, original: Invite): Promise<NextResponse> {
  const session = await getSessionFromCookies(request.headers.get('cookie'));
  try {
    const response = await db.transaction(async tx => {
      // Same lock order as revoke: asset first, then invite.
      await tx.select({ id: assets.id }).from(assets).where(eq(assets.id, original.reasonContextId!)).for('update');
      const [invite] = await tx.select().from(invites).where(eq(invites.id, original.id)).for('update');
      if (!invite || !await mediaShareAvailable(invite, tx)) {
        return NextResponse.json({ error: 'This asset is no longer shared' }, { status: 410 });
      }
      if (session?.did && session.did !== invite.toDid) {
        return NextResponse.json({ error: 'This invite is not for you' }, { status: 403 });
      }
      if (!session?.did && !await isUnclaimedStub(invite.toDid!)) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }
      if (invite.status === 'pending') {
        const proof = await prepareMechanicalAttestation({
          subjectDid: invite.toDid!, type: 'media.access.claimed',
          contextId: invite.reasonContextId!, contextType: 'media_asset',
          payload: { senderDid: invite.fromDid, recipientDid: invite.toDid, inviteId: invite.id },
        });
        await tx.update(invites).set({
          status: 'accepted', usedCount: 1, consumedBy: invite.toDid, acceptedAt: new Date().toISOString(),
        }).where(and(eq(invites.id, invite.id), eq(invites.status, 'pending')));
        await tx.insert(attestations).values(proof);
      }
      if (request.headers.get('x-media-open-disclosure') === 'v1') {
        await recordShareDisclosure(tx, invite);
      }
      const urls = mediaShareUrls(invite);
      return NextResponse.json({ ok: true, redirectUrl: session?.did ? urls.assetUrl : urls.onboardUrl });
    });
    if (response.ok && original.toDid) {
      await tryActivateClaim(original.toDid);
      const { reconcileClaimedRecipients } = await import('./claim-recipients');
      await reconcileClaimedRecipients(original.toDid).catch(() => {
        log.warn({ assetId: original.reasonContextId }, 'Claim recipient rewrite needs retry');
      });
    }
    return response;
  } catch {
    return NextResponse.json({ error: 'Share could not be claimed' }, { status: 503 });
  }
}

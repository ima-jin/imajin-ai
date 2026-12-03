import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import type { FairManifest } from '@imajin/fair';
import { buildPublicUrlAbsolute } from '@imajin/config';
import { db, assets, invites, attestations } from '@/src/db';
import { isClaimPending, tryActivateClaim } from '@/src/lib/auth/claimable-stub';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { requireAuth, resolveActingDid } from '@imajin/auth';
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
  const inviteUrl = `${buildPublicUrlAbsolute('connections')}/invite/${encodeURIComponent(invite.fromDid)}/${encodeURIComponent(invite.code)}`;
  const onboardUrl = `${buildPublicUrlAbsolute('auth')}/onboard?invite=${encodeURIComponent(invite.code)}&mediaShare=true&redirect=${encodeURIComponent(inviteUrl)}`;
  return { assetUrl, onboardUrl, inviteUrl };
}

/** Attach-in-place only. A media delivery is not a social connection or a vouch. */
export async function acceptMediaShare(request: Request, original: Invite): Promise<NextResponse> {
  const auth = await requireAuth(request, { sessionOnly: true, service: 'media' });
  try {
    const response = await db.transaction(async tx => {
      // Same lock order as revoke: asset first, then invite.
      await tx.select({ id: assets.id }).from(assets).where(eq(assets.id, original.reasonContextId!)).for('update');
      const [invite] = await tx.select().from(invites).where(eq(invites.id, original.id)).for('update');
      if (!invite || !await mediaShareAvailable(invite, tx)) {
        return NextResponse.json({ error: 'This asset is no longer shared' }, { status: 410 });
      }
      const urls = mediaShareUrls(invite);
      if ('error' in auth) {
        return NextResponse.json({ error: auth.error, redirectUrl: urls.onboardUrl }, { status: auth.status });
      }
      const did = resolveActingDid(auth.identity);
      if (did !== invite.toDid) {
        return NextResponse.json({ error: 'This invite is not for you' }, { status: 403 });
      }
      if (await isClaimPending(did)) {
        return NextResponse.json({ error: 'Sign up before opening this delivery', redirectUrl: urls.onboardUrl }, { status: 401 });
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
      return NextResponse.json({ ok: true, redirectUrl: urls.assetUrl });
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

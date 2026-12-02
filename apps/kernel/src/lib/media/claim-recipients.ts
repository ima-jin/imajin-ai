import { readFile } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import type { FairManifest } from '@imajin/fair';
import { db, assets, invites } from '@/src/db';
import { isClaimPending } from '@/src/lib/auth/claimable-stub';
import { forEachSequential } from '@/src/lib/async/sequential';
import { withAssetContentLock } from './update-asset';
import { replaceClaimedRecipient } from './frontmatter-recipients';
import { getAllowedDids } from './read-access';

/** Retry-safe owner-attributed saves; the accepted grant, not the email, is authority. */
export async function reconcileClaimedRecipients(did: string): Promise<void> {
  if (await isClaimPending(did)) return;
  const shares = await db.select().from(invites).where(and(
    eq(invites.toDid, did), eq(invites.status, 'accepted'), eq(invites.reasonContextType, 'media_asset'),
  ));
  await forEachSequential(shares, async share => {
    if (!share.toEmail || !share.reasonContextId) return;
    await withAssetContentLock(share.fromDid, async update => {
      const [asset] = await db.select().from(assets).where(eq(assets.id, share.reasonContextId!)).limit(1);
      if (asset?.status !== 'active' || asset.immutable || asset.mimeType !== 'text/markdown'
        || asset.ownerDid !== share.fromDid
        || !getAllowedDids((asset.fairManifest as FairManifest | null)?.access ?? 'private').includes(did)) return;
      const [live] = await db.select().from(invites).where(eq(invites.id, share.id)).limit(1);
      if (live?.status !== 'accepted') return;
      const previous = await readFile(asset.storagePath, 'utf8');
      const content = replaceClaimedRecipient(previous, share.toEmail!, did);
      if (content === previous) return;
      const saved = await update({
        assetId: asset.id, requesterDid: asset.ownerDid, composedBy: asset.ownerDid,
        content, claimedRecipient: { email: share.toEmail!, did },
      });
      if (!saved.ok) throw new Error('Claim recipient rewrite failed');
    });
  });
}

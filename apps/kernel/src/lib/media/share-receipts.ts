import { and, eq, inArray } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import type { FairManifest } from '@imajin/fair';
import { db, assets, invites, attestations, type Asset } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { isClaimPending } from '@/src/lib/auth/claimable-stub';
import { createLogger } from '@imajin/logger';
import { getAllowedDids } from './read-access';
import { requireMediaAuth } from './require-media-auth';

const log = createLogger('kernel');
type Executor = Pick<typeof db, 'select' | 'insert'>;
type Invite = typeof invites.$inferSelect;

export async function recordShareDisclosure(tx: Executor, invite: Invite): Promise<void> {
  const [existing] = await tx.select({ id: attestations.id }).from(attestations).where(and(
    eq(attestations.contextId, invite.id), eq(attestations.contextType, 'media_share_receipt'),
    eq(attestations.subjectDid, invite.toDid!), eq(attestations.type, 'media.access.disclosed'),
  )).limit(1);
  if (existing) return;
  await tx.insert(attestations).values(await prepareMechanicalAttestation({
    subjectDid: invite.toDid!, type: 'media.access.disclosed',
    contextId: invite.id, contextType: 'media_share_receipt',
    payload: { assetId: invite.reasonContextId, disclosure: 'sender-sees-first-open:v1' },
  }));
}

/** Called only after content bytes have been served successfully, never metadata/landing/402. */
export async function recordDisclosedOpen(assetId: string, did: string): Promise<void> {
  if (await isClaimPending(did)) return;
  await db.transaction(async tx => {
    // Asset lock serializes first-open with grant/revoke and concurrent reads.
    const [asset] = await tx.select().from(assets).where(eq(assets.id, assetId)).for('update');
    if (asset?.status !== 'active' || asset.ownerDid === did
      || !getAllowedDids((asset.fairManifest as FairManifest | null)?.access ?? 'private').includes(did)) return;
    const shares = await tx.select().from(invites).where(and(
      eq(invites.toDid, did), eq(invites.fromDid, asset.ownerDid), eq(invites.status, 'accepted'),
      eq(invites.reasonContextId, asset.id), eq(invites.reasonContextType, 'media_asset'),
    ));
    if (!shares.length) return;
    const evidence = await tx.select({ contextId: attestations.contextId, type: attestations.type })
      .from(attestations).where(and(
        inArray(attestations.contextId, shares.map(share => share.id)),
        eq(attestations.contextType, 'media_share_receipt'), eq(attestations.subjectDid, did),
      ));
    const unopened = shares.filter(share => {
      const proofs = evidence.filter(row => row.contextId === share.id);
      return proofs.some(row => row.type === 'media.access.disclosed')
        && !proofs.some(row => row.type === 'media.access.opened');
    });
    const receipts = await Promise.all(unopened.map(share =>
      prepareMechanicalAttestation({
        subjectDid: did, type: 'media.access.opened', contextId: share.id, contextType: 'media_share_receipt',
        payload: { assetId, senderDid: asset.ownerDid, disclosure: 'sender-sees-first-open:v1' },
      })));
    if (receipts.length) await tx.insert(attestations).values(receipts);
  });
}

export async function recordShareRead(request: NextRequest, asset: Asset, response: Response): Promise<void> {
  if (![200, 206].includes(response.status) || request.method !== 'GET') return;
  try {
    const auth = await requireMediaAuth(request, 'media:read');
    if ('error' in auth || auth.auth.did === asset.ownerDid) return;
    const { reconcileClaimedRecipients } = await import('./claim-recipients');
    await reconcileClaimedRecipients(auth.auth.did);
    await recordDisclosedOpen(asset.id, auth.auth.did);
  } catch {
    log.warn({ assetId: asset.id }, 'Share read receipt unavailable');
  }
}

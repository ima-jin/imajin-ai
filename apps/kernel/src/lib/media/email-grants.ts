import { and, eq, inArray, sql } from 'drizzle-orm';
import { buildPublicUrlAbsolute } from '@imajin/config';
import { resolveDidForEmail } from '@imajin/auth';
import { trustGraphInviteEmail } from '@imajin/email';
import { createLogger } from '@imajin/logger';
import { db, assets, invites, attestations, identities, type Asset } from '@/src/db';
import { findClaimableStubDid, resolveOrMintInviteTarget } from '@/src/lib/auth/claimable-stub';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { createPaymentRequestInvite } from '@/src/lib/connections/payment-request-invite';
import { sendKernelEmail } from '@/src/lib/mail/send';
import { applyDidGrants, type ApplyGrantsResult } from './apply-grants';
import { getAllowedDids } from './read-access';
import type { FairManifest } from '@imajin/fair';
import { validateGrantRecipients, RecipientValidationError, type GrantRecipient, type RecipientDeliveryOptions, type RecipientInviteOutcome } from './grant-recipients';
import { writeManifestToDisk } from './manifest-helpers';
import { forEachSequential } from '@/src/lib/async/sequential';

const log = createLogger('kernel');
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Delivery = { email: string; url: string; code: string; delivery: 'link' | 'email'; note: string; sender: string; ownerDid: string };
class GrantFailure extends Error {
  constructor(readonly result: ApplyGrantsResult) { super('Grant change failed'); }
}

type ResolvedRecipient = { did: string; email?: string };
async function recordGrantChanges(
  tx: Transaction, asset: Asset, before: Set<string>,
  additions: ResolvedRecipient[], removals: ResolvedRecipient[],
  options?: RecipientDeliveryOptions,
) {
  const removed = new Set(removals.map(r => r.did));
  const deliveries: Delivery[] = [];
  await forEachSequential(additions, async recipient => {
    if (removed.has(recipient.did)) return;
    if (!before.has(recipient.did)) await recordChange(tx, asset, recipient.did, 'granted');
    if (recipient.email) {
      const delivery = await inviteRecipient(tx, asset, { did: recipient.did, email: recipient.email }, options);
      if (delivery) deliveries.push(delivery);
    }
  });
  await forEachSequential(removals, async recipient => {
    const shared = await revokeInvites(tx, asset, recipient.did);
    // Ordinary DID-only revocations keep their existing signing/config behavior.
    if (before.has(recipient.did) && (shared || recipient.email || options)) await recordChange(tx, asset, recipient.did, 'revoked');
  });
  return deliveries;
}

async function resolveRecipients(entries: GrantRecipient[], mint: boolean) {
  const resolved: { did: string; email?: string }[] = [];
  await forEachSequential(entries, async entry => {
    if (typeof entry === 'string') resolved.push({ did: entry });
    else {
      const did = mint ? await resolveOrMintInviteTarget(entry.email)
        : await findClaimableStubDid(entry.email) ?? await resolveDidForEmail(entry.email);
      if (did) resolved.push({ did, email: entry.email });
    }
  });
  return [...new Map(resolved.map(entry => [entry.did, entry])).values()];
}

/** Same issuer-attributed, node-witness signing model as payment_request.issued. */
async function recordChange(tx: Transaction, asset: Asset, did: string, operation: 'granted' | 'revoked') {
  const privateKey = process.env.AUTH_PRIVATE_KEY;
  if (!privateKey) throw new Error('Share signing unavailable');
  const row = await prepareMechanicalAttestation({
    subjectDid: did, type: `media.access.${operation}`,
    contextId: asset.id, contextType: 'media_asset',
    payload: { senderDid: asset.ownerDid, assetId: asset.id, recipientDid: did, operation, signatureModel: 'node-witness' },
  }, undefined, { issuerDid: asset.ownerDid, privateKey });
  await tx.insert(attestations).values(row);
}

async function inviteRecipient(tx: Transaction, asset: Asset, recipient: { did: string; email: string }, options?: RecipientDeliveryOptions): Promise<Delivery | null> {
  const [existing] = await tx.select().from(invites).where(and(
    eq(invites.fromDid, asset.ownerDid), eq(invites.toDid, recipient.did),
    eq(invites.reasonContextId, asset.id), eq(invites.reasonContextType, 'media_asset'),
    inArray(invites.status, ['pending', 'accepted']),
  )).limit(1);
  if (existing && (existing.status === 'accepted' || !existing.expiresAt || new Date(existing.expiresAt) > new Date())) return null;
  const [sender] = await tx.select({ name: identities.name, handle: identities.handle })
    .from(identities).where(eq(identities.id, asset.ownerDid)).limit(1);
  const article = (asset.metadata as { article?: { title?: string } } | null)?.article;
  const title = article?.title || asset.filename;
  const note = options?.note?.trim() || `Shared “${title}” (${asset.mimeType}) with you.`;
  const delivery = options?.delivery ?? 'email';
  const invite = await createPaymentRequestInvite({
    issuerDid: asset.ownerDid, email: recipient.email, delivery, note,
    reasonContextId: asset.id, reasonContextType: 'media_asset',
    recipientDid: recipient.did, executor: tx,
  });
  return {
    email: recipient.email,
    code: invite.inviteCode, delivery,
    url: `${buildPublicUrlAbsolute('connections')}/invite/${encodeURIComponent(asset.ownerDid)}/${invite.inviteCode}`,
    note, sender: sender?.name || sender?.handle || asset.ownerDid, ownerDid: asset.ownerDid,
  };
}

async function revokeInvites(tx: Transaction, asset: Asset, did: string) {
  const related = await tx.select({ id: invites.id }).from(invites).where(and(
    eq(invites.fromDid, asset.ownerDid), eq(invites.toDid, did),
    eq(invites.reasonContextId, asset.id), eq(invites.reasonContextType, 'media_asset'),
  )).limit(1);
  await tx.update(invites).set({ status: 'revoked' }).where(and(
    eq(invites.fromDid, asset.ownerDid), eq(invites.toDid, did),
    eq(invites.reasonContextId, asset.id), eq(invites.reasonContextType, 'media_asset'),
    inArray(invites.status, ['pending', 'accepted']),
  ));
  return related.length > 0;
}

async function changeGrants(
  tx: Transaction, assetId: string, requesterDid: string,
  add: GrantRecipient[], remove: GrantRecipient[], baseUrl: string,
  options?: RecipientDeliveryOptions,
) {
  const [asset] = await tx.select().from(assets).where(eq(assets.id, assetId)).for('update');
  if (asset?.status !== 'active') throw new GrantFailure({ ok: false, status: 404, message: 'Not found' });
  if (asset.ownerDid !== requesterDid) throw new GrantFailure({ ok: false, status: 403, message: 'Forbidden' });
  if (asset.immutable) throw new GrantFailure({ ok: false, status: 403, message: 'Immutable asset — grants cannot be modified' });
  // No identity resolution, invite, or signing side effect precedes owner authorization.
  const additions = await resolveRecipients(add, true);
  const removals = await resolveRecipients(remove, false);
  if (!additions.length && !removals.length) {
    return { result: { ok: true as const, asset, recipients: { invited: [] as RecipientInviteOutcome[], granted: [] as string[], revoked: [] as string[] } }, deliveries: [] };
  }
  const before = new Set(getAllowedDids((asset.fairManifest as FairManifest)?.access));
  const deliveries = await recordGrantChanges(tx, asset, before, additions, removals, options);
  const result = await applyDidGrants(assetId, requesterDid, additions.map(r => r.did), removals.map(r => r.did), baseUrl, tx, false);
  if (!result.ok) throw new GrantFailure(result);
  return {
    result: { ...result, recipients: {
      invited: [] as RecipientInviteOutcome[],
      granted: additions.filter(r => !before.has(r.did) && !r.email).map(r => r.did),
      revoked: removals.filter(r => before.has(r.did)).map(r => r.did),
    } }, deliveries,
  };
}

/** Stable DID grants + one reason-bearing invite per active email share; no social quota. */
export async function applyEmailGrants(
  assetId: string, requesterDid: string, add: GrantRecipient[], remove: GrantRecipient[], baseUrl: string,
  contentLockHeld = false,
  options?: RecipientDeliveryOptions,
): Promise<ApplyGrantsResult> {
  try {
    const additions = validateGrantRecipients(add);
    const removals = validateGrantRecipients(remove);
    const { result, deliveries } = await db.transaction(async tx => {
      if (!contentLockHeld) {
        const lockKey = `legal-entity:${requesterDid}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      }
      return changeGrants(tx, assetId, requesterDid, additions, removals, baseUrl, options);
    });
    if (result.ok && result.asset.fairPath && result.asset.fairManifest) {
      await writeManifestToDisk(result.asset.fairManifest as FairManifest, result.asset.fairPath)
        .catch(() => log.warn({ assetId }, 'Committed share sidecar could not be mirrored'));
    }
    const invited: RecipientInviteOutcome[] = [];
    await forEachSequential(deliveries, async delivery => {
      invited.push({
        email: delivery.email, url: delivery.url, code: delivery.code, delivery: delivery.delivery,
        emailSent: delivery.delivery === 'email' ? await deliverShare(delivery) : false,
      });
    });
    if (result.ok) {
      const recipients = { ...result.recipients, invited };
      options?.onOutcome?.(recipients);
      return { ...result, recipients };
    }
    return result;
  } catch (error) {
    if (error instanceof GrantFailure) return error.result;
    if (error instanceof RecipientValidationError) return { ok: false, status: 400, message: error.message };
    // Provider/key diagnostics can contain private material; never log them.
    log.error({ assetId }, 'Email share could not be saved');
    return { ok: false, status: 503, message: 'Share could not be saved' };
  }
}

async function deliverShare(delivery: Delivery): Promise<boolean> {
  try {
    const result = await sendKernelEmail({
      purpose: 'contact', ownerDid: delivery.ownerDid, to: delivery.email,
      subject: `${delivery.sender} shared a media asset with you`,
      html: trustGraphInviteEmail({ inviterName: delivery.sender, inviteUrl: delivery.url, note: delivery.note }),
    });
    if (!result.success) log.error({}, 'Media share email delivery failed');
    return result.success;
  } catch {
    log.error({}, 'Media share email delivery failed');
    return false;
  }
}

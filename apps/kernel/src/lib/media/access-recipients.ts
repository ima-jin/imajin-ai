import { readFile } from 'node:fs/promises';
import { and, eq, inArray } from 'drizzle-orm';
import type { FairManifest } from '@imajin/fair';
import { db, assets, invites, identities, attestations, type Asset } from '@/src/db';
import { isClaimPending, findClaimableStubDid } from '@/src/lib/auth/claimable-stub';
import { resolveDidForEmail } from '@imajin/auth';
import { getAllowedDids } from './read-access';
import { contentWithRecipients, recipientsFromContent } from './frontmatter-recipients';
import { applyGrants } from './apply-grants';
import { withAssetContentLock } from './update-asset';
import { parseAccessRecipient, RecipientValidationError, type RecipientDeliveryOptions } from './grant-recipients';

export interface AccessRecipientRow {
  value: string;
  did?: string;
  name: string;
  status: 'pending' | 'claimed' | 'opened' | 'granted';
}

function checkRecipientRemoval(values: string[], value: string) {
  if (!values.includes(value)) throw new RecipientValidationError('Recipient not found');
}

export async function recipientValues(asset: Asset): Promise<string[]> {
  if (asset.mimeType === 'text/markdown') {
    return recipientsFromContent(await readFile(asset.storagePath, 'utf8'), asset.mimeType);
  }
  const dids = getAllowedDids((asset.fairManifest as FairManifest | null)?.access ?? 'private');
  const deliveries = await shareInvites(asset);
  const values: string[] = [];
  for (const did of dids) {
    const invite = deliveries.find(row => row.toDid === did);
    const pending = invite && (invite.status !== 'accepted' || await isClaimPending(did));
    values.push(pending && invite.toEmail ? invite.toEmail : did);
  }
  return values;
}

async function shareInvites(asset: Asset) {
  return db.select().from(invites).where(and(
    eq(invites.fromDid, asset.ownerDid), eq(invites.reasonContextId, asset.id),
    eq(invites.reasonContextType, 'media_asset'), inArray(invites.status, ['pending', 'accepted']),
  ));
}

async function personRow(value: string, did: string, shared: boolean): Promise<AccessRecipientRow> {
  const [person] = await db.select({ name: identities.name, handle: identities.handle })
    .from(identities).where(eq(identities.id, did)).limit(1);
  return { value, did, name: person?.name || person?.handle || 'Shared recipient', status: shared ? 'claimed' : 'granted' };
}

/** Owner-only callers; never reveal a pending email's stable stub DID or profile. */
export async function listAccessRecipients(asset: Asset): Promise<AccessRecipientRow[]> {
  const values = await recipientValues(asset);
  const deliveries = await shareInvites(asset);
  const rows: AccessRecipientRow[] = [];
  for (const value of values) {
    const invite = deliveries.find(row => row.toDid === value || row.toEmail === value);
    const did = invite?.toDid ?? (value.startsWith('did:') ? value : null);
    if (!did || (invite && (invite.status !== 'accepted' || await isClaimPending(did)))) {
      rows.push({ value, name: invite?.toEmail || value, status: 'pending' });
      continue;
    }
    const row = await personRow(value, did, !!invite);
    if (invite) {
      const evidence = await db.select({ type: attestations.type }).from(attestations).where(and(
        eq(attestations.contextId, invite.id), eq(attestations.subjectDid, did),
        eq(attestations.contextType, 'media_share_receipt'),
        inArray(attestations.type, ['media.access.disclosed', 'media.access.opened']),
      ));
      if (evidence.some(proof => proof.type === 'media.access.disclosed')
        && evidence.some(proof => proof.type === 'media.access.opened')) row.status = 'opened';
    }
    rows.push(row);
  }
  return rows;
}

async function assertNewRecipient(asset: Asset, values: string[], value: string) {
  if (values.includes(value)) throw new RecipientValidationError('This recipient already has access');
  const did = value.startsWith('did:') ? value : await findClaimableStubDid(value) ?? await resolveDidForEmail(value);
  if (did && getAllowedDids((asset.fairManifest as FairManifest | null)?.access ?? 'private').includes(did)) {
    throw new RecipientValidationError('This recipient already has access');
  }
}

/** Serialize recipient edits with content writes, so Access never overwrites a concurrent edit. */
export async function changeAccessRecipients(
  asset: Asset, requesterDid: string, raw: unknown, revoke: boolean,
  baseUrl: string, options: RecipientDeliveryOptions, authorize: () => Promise<void>,
) {
  return withAssetContentLock(asset.ownerDid, async update => {
    const [current] = await db.select().from(assets).where(eq(assets.id, asset.id)).limit(1);
    if (current?.status !== 'active') return { ok: false as const, status: 404, message: 'Not found' };
    if (current.ownerDid !== requesterDid) return { ok: false as const, status: 403, message: 'Forbidden' };
    if (current.immutable) return { ok: false as const, status: 403, message: 'Immutable asset — grants cannot be modified' };
    await authorize();
    const entry = parseAccessRecipient(raw);
    const value = typeof entry === 'string' ? entry : entry.email;
    const values = await recipientValues(current);
    if (!revoke) await assertNewRecipient(current, values, value);
    if (revoke) checkRecipientRemoval(values, value);
    if (current.mimeType !== 'text/markdown') {
      return applyGrants(current.id, requesterDid, revoke ? [] : [entry], revoke ? [entry] : [], baseUrl, true, options);
    }
    const content = await readFile(current.storagePath, 'utf8');
    const next = revoke ? values.filter(item => item !== value) : [...values, value];
    const result = await update({
      assetId: current.id, requesterDid, content: contentWithRecipients(content, next),
      authorizeRecipients: authorize, recipientDelivery: options,
    });
    if (!result.ok) return {
      ok: false as const, status: result.code === 'recipient_permission' ? 403 : 400,
      message: result.message, code: result.code,
    };
    return result;
  });
}

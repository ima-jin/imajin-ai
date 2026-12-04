import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import { createDbResolver } from '@imajin/auth/resolve-db';
import { eq } from 'drizzle-orm';
import { db, identities, notifications, type OperatorApprovalRow } from '@/src/db';
import { computeApprovalContentHash, validateApprovalRequestedPayload } from './operator-approvals';

/** Verify original signed bytes, not the source-specific public card projection. */
export async function verifyApprovalBridge(
  row: Pick<OperatorApprovalRow, 'proposalId' | 'notificationId' | 'signerDid' | 'contentHash' | 'detail'>,
): Promise<boolean> {
  if (!row.notificationId || !row.signerDid || !row.contentHash) return false;
  try {
    const [notification] = await db.select({ data: notifications.data }).from(notifications)
      .where(eq(notifications.id, row.notificationId)).limit(1);
    const data = notification?.data as Record<string, unknown> | null;
    if (!data || data.proposalId !== row.proposalId || data.signerDid !== row.signerDid
      || canonicalize((data.detail as Record<string, unknown> | null)?.bridge)
        !== canonicalize((row.detail as Record<string, unknown> | null)?.bridge)) return false;
    return verifyApprovalRequestSignature(data, row.contentHash);
  } catch {
    return false;
  }
}

/** Shared pre-persistence and decision-time verification of the original six signed fields. */
export async function verifyApprovalRequestSignature(data: Record<string, unknown>, contentHash: string): Promise<boolean> {
  try {
    if (typeof data.signerDid !== 'string' || typeof data.signature !== 'string'
      || !/^[a-f0-9]{128}$/i.test(data.signature)) return false;
    const validated = validateApprovalRequestedPayload(data);
    if (!validated.ok || validated.contentHash !== contentHash) return false;
    const fields = {
      proposalId: data.proposalId as string,
      source: data.source as string,
      kind: data.kind as string,
      summary: data.summary as string,
      keysTouched: data.keysTouched as string[],
      detail: data.detail as Record<string, unknown>,
    };
    if (computeApprovalContentHash(fields) !== contentHash) return false;
    const signer = await createDbResolver(db, identities)(data.signerDid);
    return Boolean(signer?.publicKey && authCrypto.verifySync(data.signature, canonicalize(fields), signer.publicKey));
  } catch {
    // Missing evidence, unavailable keys, or malformed legacy records cannot assert a signed marker.
    return false;
  }
}

import { eq } from 'drizzle-orm';
import { db, identities } from '@/src/db';
import type { DbExecutor } from './index';

/** Existing recipient DIDs stay unchanged; a box is bound to its signed instance owner. */
export async function requireVaultBoxRecipient(recipientDid: string, ownerDid: string, executor: DbExecutor = db) {
  const [identity] = await executor.select({ subtype: identities.subtype }).from(identities)
    .where(eq(identities.id, recipientDid)).limit(1);
  if (identity?.subtype !== 'box') return;
  const { requireBoxRecipient } = await import('@/src/lib/auth/box-claims');
  return requireBoxRecipient(recipientDid, ownerDid, executor === db ? undefined : executor);
}

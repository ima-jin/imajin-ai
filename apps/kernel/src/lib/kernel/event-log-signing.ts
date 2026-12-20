import { and, eq, isNull } from 'drizzle-orm';
import { crypto } from '@imajin/auth';
import { db, identities } from '@/src/db';
import { fetchPurposeCredential } from '@/src/lib/vault/purpose-credential';
import { getNodeDidFromConfig } from './node-identity';
import { ExternalMcpError } from './external-mcp-policy';

export const EVENT_LOG_SIGNING_PURPOSE = 'connector.event-log.observe';

/** Never substitute the node key or an alleged source author's key for the observer. */
export async function eventLogSigningIdentity(ownerDid: string) {
  try {
    const [org] = await db.select().from(identities)
      .where(and(eq(identities.id, ownerDid), isNull(identities.suspendedAt))).limit(1);
    const nodeDid = await getNodeDidFromConfig();
    if (!org || !['business', 'community', 'family'].includes(org.scope) || !nodeDid) throw new Error('Observer unavailable');
    const privateKey = await fetchPurposeCredential(ownerDid, nodeDid, EVENT_LOG_SIGNING_PURPOSE);
    if (crypto.getPublicKey(privateKey) !== org.publicKey) throw new Error('Observer key mismatch');
    return { issuerDid: ownerDid, privateKey };
  } catch {
    throw new ExternalMcpError(403, 'Organization observer signing custody required');
  }
}

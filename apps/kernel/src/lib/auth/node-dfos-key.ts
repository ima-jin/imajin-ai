import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { crypto as authCrypto } from '@imajin/auth';
import { db, identities, vaultDelegationGrants } from '@/src/db';
import { getNodeDidFromConfig } from '@/src/lib/kernel/node-identity';
import { GROUP_KEY_NAMESPACE } from '@/src/lib/vault/field-grammar';
import { getNodeSigningIdentity, getNodeXPrivateKey } from '@/src/lib/vault/sealing';

export const NODE_DFOS_PURPOSE = 'node-dfos-signing';
const UNAVAILABLE = 'Node DFOS signing custody unavailable';

/** Reuses private signing-key custody; generic vault reads/exports refuse it. */
export function nodeDfosKeyField(nodeDid: string): string {
  const id = createHash('sha256').update(nodeDid).digest('hex');
  return `${GROUP_KEY_NAMESPACE}:node-dfos-${id}`;
}

/** Per-use lookup: no cached authorization, plaintext, or signing key. */
export async function nodeDfosSigningKey(nodeDid: string) {
  try {
    if (!process.env.AUTH_PRIVATE_KEY || nodeDid !== await getNodeDidFromConfig()) throw new Error(UNAVAILABLE);
    const node = getNodeSigningIdentity();
    const [identity] = await db.select().from(identities).where(eq(identities.id, nodeDid)).limit(1);
    if (!identity || identity.subtype !== 'node' || identity.suspendedAt) throw new Error(UNAVAILABLE);
    // Nodes already using the runtime signing key need no custody migration.
    if (identity.publicKey === node.senderPubkey) {
      return { privateKeyHex: node.privateKeyHex, publicKeyHex: node.senderPubkey };
    }
    const field = nodeDfosKeyField(nodeDid);
    const grants = await db.select().from(vaultDelegationGrants).where(and(
      eq(vaultDelegationGrants.field, field), eq(vaultDelegationGrants.subject, nodeDid),
      eq(vaultDelegationGrants.grantedTo, node.senderDid), eq(vaultDelegationGrants.purpose, NODE_DFOS_PURPOSE),
      eq(vaultDelegationGrants.status, 'active'),
    )).limit(2);
    const grant = grants[0];
    if (grants.length !== 1 || grant.oneTime || (grant.expiresAt && grant.expiresAt.getTime() <= Date.now())) {
      throw new Error(UNAVAILABLE);
    }
    const { vaultService, _applyDelegationGrant } = await import('@/src/lib/vault');
    const entry = await vaultService.get(field);
    if (!entry || entry.deleted || entry.senderPubkey !== node.senderPubkey
      || entry.custodyScheme !== 'delegation-grant') throw new Error(UNAVAILABLE);
    const seed = await _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), node.senderPubkey);
    if (!seed || authCrypto.getPublicKey(seed) !== identity.publicKey) throw new Error(UNAVAILABLE);
    return { privateKeyHex: seed, publicKeyHex: identity.publicKey };
  } catch {
    throw new Error(UNAVAILABLE);
  }
}

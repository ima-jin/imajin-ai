import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { crypto } from '@imajin/auth';
import { sealSecret, wrapFieldKey } from '@imajin/vault-core';
import { db, identities, vaultDelegationGrants } from '@/src/db';
import { _applyDelegationGrant, vaultService } from './index';
import { getNodeSigningIdentity, getNodeXPrivateKey, getNodeXPublicKey, isVaultTier1 } from './sealing';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Dedicated delivery rail. Generic vault fetch continues to refuse agent keys. */
export async function sealAgentKeyToBox(tx: Transaction, ownerDid: string, agentDid: string, boxPublicKey: string) {
  if (isVaultTier1()) throw new Error('Agent custody unavailable');
  const node = getNodeSigningIdentity();
  const field = `agent-key:${ownerDid}:${agentDid}`;
  const grants = await tx.select().from(vaultDelegationGrants).where(and(
    eq(vaultDelegationGrants.subject, ownerDid), eq(vaultDelegationGrants.field, field),
    eq(vaultDelegationGrants.grantedTo, node.senderDid),
    eq(vaultDelegationGrants.purpose, `agent-instance:${agentDid}`),
    eq(vaultDelegationGrants.status, 'active'),
  )).for('share');
  const grant = grants[0];
  if (grants.length !== 1 || grant.oneTime || (grant.expiresAt && grant.expiresAt.getTime() <= Date.now())) {
    throw new Error('Agent custody unavailable');
  }
  const [agent] = await tx.select().from(identities).where(eq(identities.id, agentDid)).for('share');
  const entry = await vaultService.get(field);
  if (!agent || agent.suspendedAt || agent.subtype !== 'agent' || !entry || entry.deleted) {
    throw new Error('Agent custody unavailable');
  }
  // Integrity and owner-signature verification stay on the existing vault rail.
  const seed = await _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), entry.senderPubkey);
  if (!seed || crypto.getPublicKey(seed) !== agent.publicKey) throw new Error('Agent custody unavailable');
  const fieldKey = randomBytes(32);
  try {
    return {
      agentDid, publicKey: agent.publicKey, sealed: sealSecret(seed, fieldKey),
      wrappedKey: wrapFieldKey(fieldKey, boxPublicKey, getNodeXPrivateKey()),
      senderPublicKey: getNodeXPublicKey(),
    };
  } finally { fieldKey.fill(0); }
}
